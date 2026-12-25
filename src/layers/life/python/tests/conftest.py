# -*- coding: utf-8 -*-
"""pytest 公共配置：把 life/python 加入 sys.path，测试里可直接 import life_bridge 与 life_core。"""

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
