#!/usr/bin/env python3
"""waveview is now Periscope (periscope.py). This runs it, so that scripts,
agents and habits that call waveview.py keep working."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import periscope  # noqa: E402

if __name__ == "__main__":
    sys.exit(periscope.main())
