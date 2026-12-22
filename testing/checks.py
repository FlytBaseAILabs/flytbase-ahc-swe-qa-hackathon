"""what must always be true for the people using the app"""
import random
import time

from kit import Problem, calm, expect, fault, metres, server, truth, wait_for

CHECKS=[]
LIVE_MAX=3      # seconds, same limits as the app
DELAYED_MAX=10
SPARE=2         # time for the page to redraw


def check(level, title):
    def add(run):
        CHECKS.append((level, title, run))
        return run
    return add


@check(1, "A quick double click on Join adds a person once")
def join_once(w):
    owner=w.person("Owner")
    owner.start("Test incident")
    asha=w.person("Asha")
    asha.join(double_click=True)
    wait_for(owner.people, lambda x: any(n == "Asha" for n, _ in x), 8, "Owner sees Asha")
    time.sleep(2)
    names=[n for n, _ in owner.people()]
    expect(names.count("Asha") == 1, "Asha is in the people list once", names)
    expect(owner.count("Asha joined") == 1, "'Asha joined' is written once", owner.feed())


@check(1, "On a phone every important button can be seen and pressed")
def phone(w):
    owner=w.person("Owner", phone=True)
    owner.start("Chemical fire near the north storage tanks and pump house")
    asha=w.person("Asha", phone=True)
    asha.join()
    wait_for(owner.people, lambda x: len(x) == 2, 8, "Owner sees Asha")
    for p, last in ((owner, "End incident"), (asha, "Leave")):
        for name in (last, "Send", "Mark place", "Mark area"):
            button=p.page.get_by_role("button", name=name, exact=True)
            button.scroll_into_view_if_needed()
            reachable=button.evaluate("""b => {
                for (let e=b; e; e=e.parentElement) e.scrollLeft=0;   // a user does not scroll sideways
                const r=b.getBoundingClientRect();
                if (r.left < 0 || r.right > window.innerWidth) return `outside the screen, from ${Math.round(r.left)} to ${Math.round(r.right)} of ${window.innerWidth}`;
                const top=document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return b.contains(top) ? 'ok' : 'covered by something';
            }""")
            expect(reachable == "ok", f"{p.name} can press '{name}' on a phone", reachable)
    asha.send("sent from my phone")
    wait_for(lambda: owner.count("sent from my phone"), lambda n: n == 1, 6, "The message from the phone arrives")


@check(2, "Map and readings match the simulator while a drone flies")
def matches_simulator(w):
    place={"latitude": 18.5601, "longitude": 73.6941}
    owner=w.person("Owner")
    owner.start("Test incident")
    asha=w.person("Asha", place=place)
    asha.join()
    server("POST", "/control/sim", {"action": "reset"})
    server("POST", "/control/sim", {"action": "start"})
    server("POST", "/control/command", {"deviceId": "drone-2", "type": "takeoff"})
    w.note("control panel: Drone 2 takes off")
    wait_for(lambda: truth("drone-2")["status"], lambda s: s == "in_flight", 30, "Simulator flies Drone 2")

    # readings must belong to the chosen drone
    for number in (2, 1, 2):
        name=f"Drone {number}"
        owner.pick_drone(name)

        def compare():
            real=truth(f"drone-{number}")
            shown=owner.readings(name)
            wrong=[]
            if shown.get("flight status") != real["status"]:
                wrong.append(f"status {shown.get('flight status')}, simulator says {real['status']}")
            if abs(float(shown.get("percent", -99)) - real["battery"]) > 1.5:
                wrong.append(f"battery {shown.get('percent')}, simulator says {real['battery']}")
            here={"latitude": float(shown.get("position latitude", 0)), "longitude": float(shown.get("position longitude", 0))}
            if metres(here, real) > 25:
                wrong.append(f"position is {metres(here, real):.0f} m away from the simulator")
            return wrong
        wait_for(compare, lambda x: x == [], 5, f"The panel of {name} shows the values of {name}")
    w.note("readings of Drone 1 and Drone 2 compared")

    # the drone on the map must follow the real one
    flown=0
    last=truth("drone-2")
    for _ in range(8):
        time.sleep(1.2)
        before=truth("drone-2")
        drawn=owner.on_map().get("drone-2")
        after=truth("drone-2")
        expect(drawn, "Drone 2 is on the map", "nothing drawn")
        away=min(metres(drawn, before), metres(drawn, after))
        w.note(f"Drone 2 is drawn {away:.0f} m from the simulator position")
        expect(away < 20, "Drone 2 on the map is where the simulator says", f"{away:.0f} m away")
        flown+=metres(last, after)
        last=after
    expect(flown > 50, "Drone 2 really moved during the check", f"{flown:.0f} m")
    w.note(f"map compared 8 times while Drone 2 flew {flown:.0f} m")

    drawn=owner.person_on_map("Asha")
    expect(drawn and metres(drawn, place) < 15, "Asha on the map is where Asha really is", drawn)
    server("POST", "/control/command", {"deviceId": "drone-2", "type": "land"})


@check(2, "Old drone data never looks live, also for a person who joins late")
def old_data(w):
    owner=w.team("Owner")[0]
    wait_for(lambda: owner.drone_state("Drone 1"), lambda s: s == "live", 10, "Drone 1 is live at the start")
    fault("socket-drop", 60, value=100)
    w.note("control panel: all drone data is dropped")
    stopped=time.time()
    seen=[]
    late=None
    while time.time() - stopped < DELAYED_MAX + 6:
        age=time.time() - stopped
        state=owner.drone_state("Drone 1")
        label=owner.on_map().get("drone-1", {}).get("label", "")
        if state not in seen:
            seen.append(state)
            w.note(f"Owner sees Drone 1 as {state}, data is {age:.0f} s old")
        if age > LIVE_MAX + SPARE:
            expect(state != "live", "Drone data without updates is not called live", f"live, but {age:.0f} s old")
            expect("delayed" in label or "stale" in label, "The map also marks the old position", label)
        time.sleep(0.4)
    expect(seen[-1] == "stale", f"Data older than {DELAYED_MAX} s is called stale", seen)
    late=w.person("Late")
    late.join()
    late.page.locator(".drone-button").first.wait_for()
    for _ in range(4):
        time.sleep(0.5)
        state=late.drone_state("Drone 1")
        expect(state != "live", "A late person does not see old data as live", f"{state}, but the data is {time.time() - stopped:.0f} s old")
    calm()
    w.note("control panel: faults cleared")
    for p in (owner, late):
        wait_for(lambda: p.drone_state("Drone 1"), lambda s: s == "live", 8, f"Drone 1 is live again for {p.name}")


@check(2, "Video that says live is really moving")
def video(w):
    owner=w.team("Owner")[0]
    wait_for(lambda: owner.video()[0], lambda s: s == "live", 25, "The video becomes live")

    def watch(seconds):
        """compare pictures, a still picture must not be called live"""
        last=None
        moved=time.time()
        labels=[]
        end=time.time() + seconds
        while time.time() < end:
            label, picture=owner.video()
            if picture != last:
                last=picture
                moved=time.time()
            still=time.time() - moved
            if label not in labels:
                labels.append(label)
            expect(not (label == "live" and still > LIVE_MAX + SPARE), "Video called live is moving", f"label says live, but the picture did not change for {still:.0f} s")
            time.sleep(0.5)
        return labels
    expect("live" in watch(5), "Healthy video is called live", owner.video()[0])
    fault("video-freeze", 60, deviceId="drone-1")
    w.note("control panel: video of Drone 1 freezes")
    labels=watch(12)
    w.note(f"labels during the freeze: {labels}")
    expect(owner.video()[0] != "live", "Frozen video is not called live", labels)
    calm()
    w.note("control panel: faults cleared")
    wait_for(lambda: owner.video()[0], lambda s: s == "live", 25, "Video comes back by itself")


@check(3, "Everyone sees the same messages and marks once, private ones stay private")
def same_for_all(w):
    owner, asha, ravi=w.team("Owner", "Asha", "Ravi")
    photo=owner.page.screenshot()
    owner.send("north gate is open", photo=photo)
    for p in (asha, ravi):
        wait_for(lambda: p.count("north gate is open"), lambda n: n >= 1, 5, f"{p.name} gets the message")
    asha.send("only you should read this", to="Owner")
    ravi.send("everyone out now", urgent=True)
    for p in (owner, asha):
        wait_for(lambda: p.count("everyone out now"), lambda n: n >= 1, 5, f"{p.name} gets the urgent message")
    p=asha.page.locator(".message-photo")
    p.wait_for()
    expect(p.evaluate("i => i.naturalWidth") > 0, "Asha sees the photo", "empty picture")
    expect(asha.page.locator(".urgent").count() == 1, "Asha gets the urgent message on top of the screen", "no banner")

    w.note("Owner marks a place on the map")
    owner.page.get_by_role("button", name="Mark place").click()
    box=owner.page.get_by_test_id("map-canvas").bounding_box()
    if owner.page.locator(".urgent").count():
        owner.page.locator(".urgent button").click()
    owner.page.mouse.click(box["x"] + box["width"] * 0.7, box["y"] + box["height"] * 0.4)
    owner.page.get_by_label("Name of the mark").fill("Tank 3")
    owner.page.get_by_role("button", name="Save").click()

    def mark(p):
        return [t for t in p.on_map().values() if t["label"] == "Tank 3"]
    for p in (owner, asha, ravi):
        wait_for(lambda: len(mark(p)), lambda n: n == 1, 6, f"{p.name} sees Tank 3 on the map once")
        expect(metres(mark(p)[0], mark(owner)[0]) < 1, "The mark is at the same place for everyone", mark(p))
    time.sleep(2)
    for p in (owner, asha, ravi):
        for text in ("north gate is open", "everyone out now"):
            expect(p.count(text) == 1, f"{p.name} has '{text}' once", p.feed())
    expect(owner.count("only you should read this") == 1, "Owner gets the private message", owner.feed())
    expect(ravi.count("only you should read this") == 0, "Ravi does not see a private message for Owner", ravi.feed())


@check(3, "After losing the network a person gets everything they missed")
def network(w):
    owner, asha=w.team("Owner", "Asha")
    asha.send("before the tunnel")
    asha.note("loses the network")
    asha.context.set_offline(True)
    wait_for(lambda: dict(owner.people())["Asha"], lambda s: s.startswith("disconnected"), DELAYED_MAX + 5, "Owner sees that Asha is disconnected")
    expect(asha.page.get_by_text("Not updating").count() == 1, "Asha is told that the page is not updating", "no warning")
    owner.send("road is closed")
    owner.send("use the south gate")
    asha.note("has the network again")
    asha.context.set_offline(False)
    for text in ("road is closed", "use the south gate"):
        wait_for(lambda: asha.count(text), lambda n: n == 1, 10, f"Asha gets the missed message '{text}'")
    wait_for(lambda: dict(owner.people())["Asha"], lambda s: s.startswith("live"), 8, "Owner sees Asha live again")
    feed=[x for x in asha.feed() if "road" in x or "south" in x]
    expect("road" in feed[0], "Missed messages are in the right order", feed)
    fault("socket-refuse", 6)
    w.note("control panel: live connection is cut and refused for 6 s")
    wait_for(lambda: owner.drone_state("Drone 1"), lambda s: s == "disconnected", 4, "Drone 1 is shown as disconnected")
    wait_for(lambda: owner.drone_state("Drone 1"), lambda s: s == "live", 16, "Drone 1 is live again without a reload")


@check(3, "Ending the incident cuts everyone off and closes the link")
def ending(w):
    owner, asha=w.team("Owner", "Asha")
    owner.finish("End incident")
    wait_for(lambda: asha.page.get_by_text("This incident has ended").count(), lambda n: n == 1, 6, "Asha is told that the incident has ended")
    expect(asha.page.locator(".incident-map").count() == 0, "Asha has no live map any more", "map is still open")
    new=w.person("New")
    new.note("opens the old link")
    new.page.goto(w.link)
    new.page.get_by_label("Your name").fill("New")
    new.page.get_by_role("button", name="Join").click()
    wait_for(lambda: new.page.get_by_role("alert").all_inner_texts(), lambda x: any("ended" in t for t in x), 6, "The old link is refused")
    asha.note("tries to open the history")
    asha.page.goto(w.link.split("/join")[0] + "/history")
    wait_for(lambda: asha.page.get_by_role("alert").all_inner_texts(), lambda x: any("Only the owner" in t for t in x), 6, "Only the owner can open the history")


@check(3, "History has everything, in order, with the right names")
def history(w):
    owner, asha=w.team("Owner", "Asha")
    asha.send("smoke from tank 3")
    owner.send("team is on the way", to="Asha")
    asha.finish("Leave")
    wait_for(lambda: dict(owner.people())["Asha"], lambda s: s == "left", 6, "Owner sees that Asha left")
    owner.finish("End incident")
    owner.page.get_by_text("Open the history").click()
    owner.page.locator(".history .feed li").first.wait_for()
    lines=[" ".join(x.split()) for x in owner.page.locator(".history .feed li > div").all_inner_texts()]
    must=["Incident started", "Owner joined", "Asha joined", "Asha to everyone smoke from tank 3", "Owner to Asha team is on the way", "Asha left", "Owner ended the incident"]
    at=-1
    for text in must:
        expect(text in lines, f"History has '{text}'", lines)
        expect(lines.index(text) > at, f"'{text}' is in the right order", lines)
        at=lines.index(text)
    text=owner.page.locator(".history").inner_text()
    expect("Record check passed" in text, "The record check passes", text[:200])
    expect(owner.page.locator(".history textarea, .history form").count() == 0, "Nothing in the history can be edited", "found a form")


@check(3, "Random use by three people ends with the same picture for all")
def explorer(w, seed):
    w.note(f"random seed {seed}, run again with: py run.py --seed {seed}")
    r=random.Random(seed)
    team=w.team("Owner", "Asha", "Ravi")
    sent=[]     # text and who may read it
    away=None
    for n in range(12):
        p=r.choice([x for x in team if x is not away])
        action=r.choice(["message", "message", "private", "reload", "network"])
        if action == "message":
            text=f"message number {n:02}"
            p.send(text)
            sent.append((text, team))
        elif action == "private":
            other=r.choice([x for x in team if x is not p])
            text=f"private number {n:02}"
            p.send(text, to=other.name)
            sent.append((text, [p, other]))
        elif action == "reload" and p is not away:
            p.note("reloads the page")
            p.page.reload()
            p.page.locator(".feed li").first.wait_for()
            p.page.get_by_role("group", name="Send to").get_by_role("button").nth(2).wait_for()
        elif away is None:
            away=p
            p.note("loses the network")
            p.context.set_offline(True)
        else:
            away.note("has the network again")
            away.context.set_offline(False)
            away=None
    if away:
        away.note("has the network again")
        away.context.set_offline(False)
    for p in team:
        should=[text for text, who in sent if p in who]

        def has():
            return [line.split("number ")[0].split("\n")[-1] + "number " + line.split("number ")[1][:2] for line in p.feed() if "number " in line]
        wait_for(has, lambda x: x == should, 12, f"{p.name} has exactly {should}")
    w.note(f"{len(sent)} messages compared for 3 people")
