"""Generate the single-image PDF used by the Rust extraction test."""

import time
from pathlib import Path

from PIL import Image


def main():
    timestamp = time.gmtime(0)
    Image.new("RGB", (128, 128), (255, 10, 10)).save(
        Path(__file__).with_name("synthetic-raster.pdf"),
        creationDate=timestamp,
        modDate=timestamp,
    )


if __name__ == "__main__":
    main()
