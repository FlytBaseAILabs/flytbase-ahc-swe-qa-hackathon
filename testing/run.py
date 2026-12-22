"""py run.py            run all checks
py run.py --show     watch the windows
py run.py video      only checks with this word in the title"""
import html
import os
import random
import sys
import time

from playwright.sync_api import sync_playwright

from checks import CHECKS, explorer
from kit import Problem, World, calm, server

RESULTS=os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")


def try_once(browser, run, folder, prefix, options):
    """returns the problem or None, with steps and pictures"""
    w=World(browser)
    problem=None
    try:
        run(w, **options)
        if w.crashes:
            problem=Problem("The page has no errors", w.crashes)
    except Problem as e:
        problem=e
    except Exception as e:
        problem=Problem("A user can finish this step", str(e).split("\n")[0])
    pictures=w.pictures(folder, prefix)
    w.close()
    calm()
    return problem, w.steps, pictures


def run_all(browser, only="", seed=None, folder=RESULTS):
    os.makedirs(folder, exist_ok=True)
    results=[]
    for number, (level, title, run) in enumerate(CHECKS, 1):
        if only.lower() not in title.lower():
            continue
        began=time.time()
        options={"seed": seed or random.randrange(1, 100000)} if run is explorer else {}   # same seed for the second try
        problem, steps, pictures=try_once(browser, run, folder, f"{number}", options)
        again=None
        if problem:     # try again, to know if it always happens
            again=try_once(browser, run, folder, f"{number}-again", options)[0] is not None
        took=time.time() - began
        results.append({"level": level, "title": title, "problem": problem, "again": again, "steps": steps, "pictures": pictures, "took": took})
        print(f"{'FAIL' if problem else 'ok  '}  level {level}  {title}  ({took:.0f} s)")
        if problem:
            print(f"      should: {problem.should}\n      saw:    {problem.saw[:300]}\n      {'happened 2 of 2 times' if again else 'happened 1 of 2 times, not sure'}")
    return results


def report(results, folder=RESULTS):
    """one page with the evidence"""
    e=html.escape
    bad=[r for r in results if r["problem"]]
    out=["<!doctype html><meta charset=utf-8><title>Test report</title><style>body{font:16px sans-serif;max-width:1000px;margin:24px auto;padding:0 16px}.bad{border-left:6px solid #c00;padding-left:12px}.ok{border-left:6px solid #080;padding-left:12px}pre{background:#f3f3f3;padding:8px;white-space:pre-wrap}img{max-width:48%;margin:4px;border:1px solid #999;vertical-align:top}</style>"]
    out.append(f"<h1>{'Healthy' if not bad else f'{len(bad)} problem(s) found'}</h1><p>{len(results)} checks, {time.strftime('%d %b %Y %H:%M')}</p>")
    for r in bad + [x for x in results if not x["problem"]]:
        p=r["problem"]
        out.append(f"<div class={'bad' if p else 'ok'}><h2>{e(r['title'])}</h2><p>Level {r['level']}, {r['took']:.0f} s</p>")
        if p:
            out.append(f"<p><b>Should:</b> {e(p.should)}<br><b>Saw:</b> {e(p.saw)}<br><b>Repeat:</b> {'happened 2 of 2 times' if r['again'] else 'happened 1 of 2 times'}</p>")
        out.append(f"<details {'open' if p else ''}><summary>Steps and pictures</summary><pre>{e(chr(10).join(r['steps']))}</pre>")
        out+=[f"<img src='{e(file)}' alt='{e(name)}' title='{e(name)}'>" for name, file in r["pictures"]]
        out.append("</details></div>")
    path=os.path.join(folder, "report.html")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out))
    return path


def open_browser(p, show):
    program=os.environ.get("TEST_BROWSER")
    where={"executable_path": program} if program else {"channel": "msedge"}
    return p.chromium.launch(headless=not show, args=os.environ.get("TEST_BROWSER_ARGS", "").split(), **where)


def main():
    sys.stdout.reconfigure(errors="replace", line_buffering=True)
    words=sys.argv[1:]
    seed=int(words[words.index("--seed") + 1]) if "--seed" in words else None
    only=" ".join(x for x in words if not x.startswith("--") and x != str(seed))
    try:
        health=server("GET", "/health")
    except OSError:
        sys.exit("The app is not running. Start it with: docker compose watch")
    if health["simulator"] != "connected" or health["video"] != "up":
        sys.exit(f"The app is not ready yet: {health}")
    calm()
    with sync_playwright() as p:
        browser=open_browser(p, "--show" in words)
        results=run_all(browser, only, seed)
        browser.close()
    bad=sum(r["problem"] is not None for r in results)
    print(f"\n{'HEALTHY' if not bad else f'{bad} PROBLEM(S) FOUND'}   {sum(r['took'] for r in results):.0f} s\nreport: {report(results)}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
