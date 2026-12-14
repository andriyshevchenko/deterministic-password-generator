"""Smoke-тест сторінки в справжньому браузері з увімкненим CSP.

Запуск: pip install playwright && playwright install chromium && python tests/smoke.py
"""
import functools
import http.server
import json
import os
import pathlib
import sys
import threading

from playwright.sync_api import expect, sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
VECTORS = json.loads((ROOT / "tests" / "vectors.json").read_text(encoding="utf-8"))["vectors"]


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    handler.log_message = lambda *a, **k: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main():
    srv = serve()
    url = f"http://127.0.0.1:{srv.server_address[1]}/index.html"
    errors, outside = [], []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 400, "height": 900}, accept_downloads=True)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("request", lambda r: outside.append(r.url) if not r.url.startswith(url.rsplit("/", 1)[0]) else None)
        page.goto(url)

        expect(page.locator("#selftest")).to_have_text("самоперевірка v1 ✓", timeout=60000)

        # Вектор 2 через реальне введення з клавіатури.
        v = VECTORS[1]
        for i, raw in enumerate(v["raw"]):
            page.locator(f"#ans-{i}").press_sequentially(raw)
        for i, canon in enumerate(v["canonical"]):
            expect(page.locator(f"#ans-{i}")).to_have_value(canon)
        page.locator("#generateBtn").click()
        expect(page.locator("#emailOutput")).to_have_text(v["email"], timeout=60000)
        expect(page.locator("#passwordOutput")).to_have_text(v["password"])
        expect(page.locator("#codeOutput")).to_have_text(v["code"])

        # Відкинутий символ блокує генерацію, доки поле не очищено.
        page.locator("#ans-3").fill("")
        page.locator("#ans-3").press_sequentially("Петренко1")
        expect(page.locator("#rj-3")).to_contain_text("«1»")
        expect(page.locator("#resultBox")).not_to_be_visible()
        page.locator("#generateBtn").click()
        expect(page.locator("#formError")).to_contain_text("#4")
        page.locator("#ans-3").fill("")
        page.locator("#ans-3").press_sequentially("Петренко")
        expect(page.locator("#rj-3")).to_be_empty()

        # Екранна клавіатура: розкладка під поле, вводить у поле.
        page.locator("#toggleKbdBtn").click()
        page.locator("#ans-6").click()
        for _ in range(len("травень")):
            page.locator("#kbdRows .key-btn", has_text="⌫").dispatch_event("pointerdown")
        expect(page.locator("#ans-6")).to_have_value("")
        for ch in "травень":
            page.locator("#kbdRows .key-btn", has_text=ch).first.dispatch_event("pointerdown")
        expect(page.locator("#ans-6")).to_have_value("травень")

        page.locator("#generateBtn").click()
        expect(page.locator("#emailOutput")).to_have_text(v["email"], timeout=60000)
        page.locator("#closeKbdBtn").click()

        # Набір словом через IME (як Gboard): статус має оновлюватись ще до підтвердження слова.
        last = len(v["raw"]) - 1
        cdp = page.context.new_cdp_session(page)
        page.locator(f"#ans-{last}").fill("")
        page.locator(f"#ans-{last}").click()
        word = v["raw"][last]
        for i in range(1, len(word) + 1):
            cdp.send("Input.imeSetComposition", {"text": word[:i], "selectionStart": i, "selectionEnd": i})
        expect(page.locator(f"#st-{last}")).to_have_text("✓")
        cdp.send("Input.insertText", {"text": word})

        # Enter в останньому полі генерує; копіювання після цього не стирає результат.
        page.locator(f"#ans-{last}").press("Enter")
        expect(page.locator("#emailOutput")).to_have_text(v["email"], timeout=60000)
        page.locator(".btn-copy[data-target='emailOutput']").click()
        expect(page.locator("#emailOutput")).to_have_text(v["email"])

        # files.html: бінарний файл → JSON → «експорт» (CRLF, інший порядок, чужі записи) → той самий файл.
        page.goto(url.rsplit("/", 1)[0] + "/files.html")
        tmp = ROOT / "tests" / "_tmp"
        tmp.mkdir(exist_ok=True)
        original = os.urandom(60_000)
        (tmp / "archive.7z").write_bytes(original)
        page.set_input_files("#packInput", str(tmp / "archive.7z"))
        page.locator("#packBtn").click()
        with page.expect_download() as dl:
            page.get_by_text("Завантажити JSON").click()
        dl.value.save_as(str(tmp / "import.json"))
        imp = json.loads((tmp / "import.json").read_text(encoding="utf-8"))
        imp["items"] = [{"type": 1, "name": "other", "login": {}}] + [
            {**it, "notes": it["notes"].replace("\n", "\r\n")} for it in reversed(imp["items"])]
        (tmp / "export.json").write_text(json.dumps(imp, ensure_ascii=False), encoding="utf-8")
        page.set_input_files("#unpackInput", str(tmp / "export.json"))
        page.locator("#unpackBtn").click()
        expect(page.locator("#unpackOut")).to_contain_text("контрольна сума збігається")
        with page.expect_download() as dl2:
            page.locator("#unpackOut a").first.click()
        dl2.value.save_as(str(tmp / "restored.7z"))
        assert (tmp / "restored.7z").read_bytes() == original, "files.html: файл не відновився байт у байт"
        for f in tmp.iterdir():
            f.unlink()
        tmp.rmdir()

        browser.close()
    srv.shutdown()

    if errors or outside:
        print("ПОМИЛКИ:", errors, "ЗОВНІШНІ ЗАПИТИ:", outside)
        sys.exit(1)
    print("OK: сторінка працює з увімкненим CSP, зовнішніх запитів немає")


if __name__ == "__main__":
    main()
