"""python -m sqlguard bench    the attack suite and Spider checks, written to results/. Fails if an attack gets
                              through both layers or an ordinary question is refused.
python -m sqlguard demo     the same, then the live page's data in docs/"""
import sys

from . import bench, demo


def main(argv):
    if argv not in (["bench"], ["demo"]):
        print(__doc__)
        return 2
    text, held = bench.bench()
    print(text)
    if argv == ["demo"]:
        demo.build()
    return 0 if held else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
