from importlib.metadata import distribution
from pathlib import Path
import tomllib

from lucidllm_memory import scaffold_state


def test_public_scaffold_state():
    assert scaffold_state == "scaffold"


def test_installed_metadata():
    project_file = Path(__file__).resolve().parents[1] / "pyproject.toml"
    project = tomllib.loads(project_file.read_text(encoding="utf-8"))["project"]
    metadata = distribution("lucidllm-memory").metadata
    assert metadata["Name"] == "lucidllm-memory"
    assert metadata["Version"] == project["version"]
    assert metadata["Requires-Python"] == ">=3.12"
    assert metadata["License-Expression"] == "Apache-2.0"
