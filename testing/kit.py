"""tools for the tests: people in browsers, the simulator truth, and evidence"""
import json
import math
import os
import time
import urllib.request

APP=os.environ.get("APP_URL", "http://localhost:4010")
API=os.environ.get("API_URL", "http://localhost:4000") + "/api"


class Problem(Exception):
    """the app did something wrong for a user"""
    def __init__(self, should, saw):
        super().__init__(f"{should} | saw: {saw}")
        self.should=should
        self.saw=str(saw)


def expect(ok, should, saw):
    if not ok:
        raise Problem(should, saw)


def wait_for(read, good, seconds, should):
    """read again and again until good, returns how long it took"""
    start=time.time()
    while True:
        value=read()
        if good(value):
            return time.time() - start
        expect(time.time() - start < seconds, f"{should}, within {seconds} s", value)
        time.sleep(0.25)


def server(method, path, body=None):
    """control panel calls, same as its buttons"""
    data=json.dumps(body).encode() if body is not None else None
    req=urllib.request.Request(API + path, data=data, method=method, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as res:
        return json.loads(res.read())


def truth(drone):
    """what the simulator says is really happening"""
    return server("GET", "/control/state")["drones"][drone]


def fault(kind, seconds, **more):
    server("POST", "/control/fault", {"kind": kind, "seconds": seconds, **more})


def calm():
    """remove all faults"""
    server("DELETE", "/control/fault")


def metres(a, b):
    north=(a["latitude"] - b["latitude"]) * 111320
    east=(a["longitude"] - b["longitude"]) * 111320 * math.cos(math.radians(a["latitude"]))
    return math.hypot(north, east)


class Person:
    """one user with their own browser window, sees only what a user sees"""
    def __init__(self, world, name, phone=False, place=None):
        self.world=world
        self.name=name
        size={"width": 390, "height": 844} if phone else {"width": 1100, "height": 800}
        self.context=world.browser.new_context(viewport=size, has_touch=phone)
        if place:
            self.context.add_init_script(f"sessionStorage.setItem('test-place', '{json.dumps(place)}')")
        self.page=self.context.new_page()
        self.page.set_default_timeout(15000)
        self.page.on("pageerror", lambda e: world.crashes.append(f"{name}: {e}"))
        world.people.append(self)

    def note(self, text):
        self.world.note(f"{self.name}: {text}")

    def start(self, incident):
        self.note(f"starts incident '{incident}'")
        self.page.goto(APP + "/start")
        self.page.get_by_label("What is happening?").fill(incident)
        self.page.get_by_label("Your name").fill(self.name)
        self.page.get_by_role("button", name="Start incident").click()
        self.page.wait_for_url("**/incident")
        self.world.link=self.page.evaluate("sessionStorage.getItem('incident-link')")

    def join(self, double_click=False):
        self.note("opens the link and joins" + (" with a quick double click" if double_click else ""))
        self.page.goto(self.world.link)
        self.page.get_by_label("Your name").fill(self.name)
        self.page.wait_for_timeout(300)
        button=self.page.get_by_role("button", name="Join")
        button.dblclick() if double_click else button.click()
        self.page.wait_for_url("**/incident")

    def people(self):
        """rows of the people list: name and state"""
        rows=self.page.get_by_label("People", exact=True).locator("li").all_inner_texts()
        out=[]
        for row in rows:
            parts=[x.strip() for x in row.split("\n") if x.strip()]
            name=parts[0].replace("(you)", "").replace("· owner", "").strip()
            out.append((name, parts[-1]))
        return out

    def feed(self):
        """lines of What happened, without the time"""
        return self.page.locator(".feed li > div").all_inner_texts()

    def count(self, text):
        return sum(text in line for line in self.feed())

    def send(self, text, to=None, urgent=False, photo=None):
        self.note(f"sends '{text}'" + (f" only to {to}" if to else "") + (" as urgent" if urgent else "") + (" with a photo" if photo else ""))
        self.page.get_by_label("Message", exact=True).fill(text)
        group=self.page.get_by_role("group", name="Send to")
        group.get_by_role("button", name="Everyone", exact=True).click()   # start clean, a second click on a name removes it
        if to:
            group.get_by_role("button", name=to, exact=True).click()
        box=self.page.get_by_label("Urgent")
        if box.is_checked() != urgent:
            box.click()
        if photo:
            self.page.locator("input[type=file]").set_input_files({"name": "scene.png", "mimeType": "image/png", "buffer": photo})
            self.page.get_by_text("Photo added").wait_for()
        self.page.get_by_role("button", name="Send", exact=True).click()
        self.page.wait_for_function("document.querySelector('textarea').value === ''")

    def finish(self, button):
        self.note(f"clicks {button}")
        self.page.get_by_role("button", name=button, exact=True).click()
        self.page.get_by_role("button", name="Yes", exact=True).click()

    def pick_drone(self, name):
        self.page.locator(".drone-button", has_text=name).click()

    def drone_state(self, name):
        """live, delayed, stale, disconnected or unavailable"""
        return self.page.locator(".drone-button", has_text=name).locator("[data-freshness]").get_attribute("data-freshness")

    def readings(self, drone_name):
        """all values in the details panel of one drone"""
        rows=self.page.get_by_label(f"{drone_name} details").locator("dl > div").all_inner_texts()
        return dict([x.strip() for x in row.split("\n") if x.strip()][:2] for row in rows if "\n" in row)

    def on_map(self):
        """everything drawn on the map right now"""
        things=self.page.evaluate("window.whatMapShows ? window.whatMapShows() : []")
        return {t["id"]: t for t in things}

    def person_on_map(self, name):
        return next((t for t in self.on_map().values() if t["id"].startswith("person:") and t["label"].split(" · ")[0] == name), None)

    def video(self):
        """what the video label says, and a picture of the video"""
        label=self.page.get_by_test_id("video-state")
        before=label.get_attribute("data-freshness")
        picture=self.page.get_by_test_id("video-player").screenshot()
        after=label.get_attribute("data-freshness")
        return before if before == after else "changing", picture


class World:
    """one check: its people, its steps and its pictures"""
    def __init__(self, browser):
        self.browser=browser
        self.people=[]
        self.steps=[]
        self.crashes=[]
        self.link=""
        self.began=time.time()

    def note(self, text):
        self.steps.append(f"{time.time() - self.began:5.1f} s  {text}")

    def person(self, name, **options):
        return Person(self, name, **options)

    def team(self, *names):
        """first person starts, the others join by link"""
        people=[self.person(n) for n in names]
        people[0].start("Test incident")
        for p in people[1:]:
            p.join()
        for p in people:
            wait_for(lambda: sorted(n for n, _ in p.people()), lambda x: x == sorted(names), 10, f"{p.name} sees everyone exactly once")
        return people

    def pictures(self, folder, prefix):
        """save what every person sees"""
        saved=[]
        for p in self.people:
            file=f"{prefix}-{p.name}.png"
            try:
                p.page.screenshot(path=os.path.join(folder, file), timeout=8000)
                saved.append((p.name, file))
            except Exception:
                pass
        return saved

    def close(self):
        for p in self.people:
            p.context.close()
