"""Run with /usr/bin/python3 tests/writer.py PATH_TO_SYNTHETIC_FIXTURES."""

import json
import pathlib
import subprocess
import sys
import tempfile
import time
import uuid
import uno

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "libreoffice"))
import Autonomics as api

out = pathlib.Path(sys.argv[1]).resolve()
one, two = [json.loads((out / name).read_text()) for name in ("v1.json", "v2.json")]
with tempfile.TemporaryDirectory() as tmp:
    pipe = "pipe,name=autonomics" + uuid.uuid4().hex + ";urp;"
    process = subprocess.Popen(
        [
            "libreoffice",
            "--headless",
            "--norestore",
            "-env:UserInstallation=" + pathlib.Path(tmp).as_uri(),
            "--accept=" + pipe + "StarOffice.ComponentContext",
        ]
    )
    try:
        local = uno.getComponentContext()
        resolver = local.ServiceManager.createInstanceWithContext(
            "com.sun.star.bridge.UnoUrlResolver", local
        )
        for i in range(100):
            try:
                ctx = resolver.resolve("uno:" + pipe + "StarOffice.ComponentContext")
                break
            except Exception:
                if i == 99:
                    raise
                time.sleep(0.1)
        desktop = ctx.ServiceManager.createInstanceWithContext(
            "com.sun.star.frame.Desktop", ctx
        )

        def open_doc(url):
            return desktop.loadComponentFromURL(
                url, "_blank", 0, (api.prop("Hidden", True),)
            )

        doc = open_doc("private:factory/swriter")
        api.apply_packet(doc, one)
        url = (out / "sample.odt").as_uri()
        doc.storeAsURL(
            url, (api.prop("FilterName", "writer8"), api.prop("Overwrite", True))
        )
        doc.close(True)
        doc = open_doc(url)
        assert api.packet(doc) == one and doc.Footnotes.Count == 1
        assert api.review(doc, two)
        api.apply_packet(doc, two)
        doc.store()
        doc.close(True)
        doc = open_doc(url)
        assert api.packet(doc) == two
        for key, value in api.values(two).items():
            assert doc.TextFieldMasters.getByName(api.master(key)).Content == value
        try:
            api.apply_packet(doc, one)
            raise AssertionError("old revision accepted")
        except ValueError:
            pass
        doc.storeToURL(
            (out / "submission.pdf").as_uri(),
            (api.prop("FilterName", "writer_pdf_Export"),),
        )
        doc.close(True)
        desktop.terminate()
        print("Writer ODT, footnote, refresh, reopen, stale rejection and PDF passed")
    finally:
        process.terminate()
        process.wait(timeout=10)
