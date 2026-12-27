"""Round trip four synthetic CSL outputs through Pandoc, checking wording and order."""

from pathlib import Path
from subprocess import check_output
from sys import argv
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import re

root = Path(argv[1]).resolve()


def plain(path):
    text = check_output(["pandoc", str(path), "-t", "plain", "--wrap=none"]).decode()
    # DOCX plain reader marks superscript as ^(...). Compare text, not typography.
    return re.sub(r"\s+", "", re.sub(r"\^\(([^)]+)\)", r"\1", text))


for i, name in enumerate(("APA", "Vancouver", "GB numeric", "GB author-date")):
    with TemporaryDirectory() as temp:
        with ZipFile(root / f"{i}.zip") as bundle:
            bundle.extractall(temp)
        result = root / f"pandoc-{i}.docx"
        check_output(["pandoc", "--citeproc", "paper.md", "-o", str(result)], cwd=temp)
        expected = plain(root / f"{i}.docx")
        actual = plain(result)
        assert expected == actual, (name, expected, actual)
        print(name, "citation and bibliography text passed")
with ZipFile(root / "submission.docx") as static:
    assert all("customXml" not in n for n in static.namelist())
    assert all(b"Autonomics:" not in static.read(n) for n in static.namelist())
assert plain(root / "submission.docx") == plain(root / "0.docx")
