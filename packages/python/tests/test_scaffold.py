from importlib.metadata import distribution

from lucidllm_memory import scaffold_state


def test_public_scaffold_state():
    assert scaffold_state == "scaffold"


def test_installed_metadata():
    metadata = distribution("lucidllm-memory").metadata
    assert metadata["Name"] == "lucidllm-memory"
    assert metadata["Version"] == "0.1.0.dev14"
    assert metadata["Requires-Python"] == ">=3.12"
    assert metadata["License-Expression"] == "Apache-2.0"
