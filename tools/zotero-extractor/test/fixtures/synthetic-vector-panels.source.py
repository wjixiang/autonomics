"""Generate vector-figure fixtures using only the Python standard library."""
from pathlib import Path


def stream(text, dictionary=""):
    data = text.encode("ascii")
    return f"<< {dictionary} /Length {len(data)} >>\nstream\n".encode() + data + b"\nendstream"


def text(x, y, value, size=10):
    value = value.replace("(", "\\(").replace(")", "\\)")
    return f"BT /F1 {size} Tf {x} {y} Td ({value}) Tj ET\n"


def panel(x, y):
    return f"q 1 0 0 1 {x} {y} cm /Plot Do Q\n"


def page_one():
    return (
        text(48, 738, "Left column body before the figure.")
        + text(320, 738, "Right column body before the figure.")
        + panel(52, 554)
        + panel(342, 554)
        + panel(52, 434)
        + panel(342, 434)
        + text(52, 646, "(a)")
        + text(342, 646, "(b)")
        + text(52, 526, "(c)")
        + text(342, 526, "(d)")
        + text(52, 405, "Figure 1. Combined vector plots span both columns and share one caption across the page.")
        + text(52, 392, "Each panel uses a common scale.")
        + text(52, 348, "Left column body after the figure.")
        + text(320, 348, "Right column body after the figure.")
    )


def page_two():
    return (
        panel(52, 560)
        + panel(342, 560)
        + text(52, 533, "Fig. 2: Left experiment")
        + text(342, 533, "Fig. 3: Right experiment")
        + text(52, 454, "Table 1. Numbers with decorative rules")
        + "0 G 52 440 m 238 440 l S 52 414 m 238 414 l S 52 388 m 238 388 l S\n"
        + text(58, 426, "A               23")
        + text(58, 400, "B               42")
    )


def main():
    resources = "/Resources << /Font << /F1 4 0 R >> /XObject << /Plot 5 0 R >> >>"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R {resources} >>".encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        stream(
            "0 G 0.7 w 0 0 m 180 0 l 0 0 m 0 76 l S\n"
            "0.1 0.4 0.8 rg 12 0 28 32 re 52 0 28 52 re 92 0 28 40 re 132 0 28 61 re f\n"
            "1 0 0 RG 2 w 12 28 m 70 82 120 15 170 69 c S",
            "/Type /XObject /Subtype /Form /BBox [-2 -2 185 85]",
        ),
        stream(page_one()),
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R {resources} >>".encode(),
        stream(page_two()),
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(pdf)
    pdf.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        pdf.extend(f"{offset:010} 00000 n \n".encode())
    pdf.extend(f"trailer\n<< /Root 1 0 R /Size {len(objects) + 1} >>\nstartxref\n{xref}\n%%EOF\n".encode())
    Path(__file__).with_name("synthetic-vector-panels.pdf").write_bytes(pdf)


if __name__ == "__main__":
    main()
