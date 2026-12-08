import importlib.util
from pathlib import Path

CHECKLIST_PATH = Path(__file__).resolve().parents[1] / "checklists" / "02_ui_primitives_themes.py"
SPEC = importlib.util.spec_from_file_location("ui_primitives_checklist", CHECKLIST_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MODULE)


def _write_component(tmp_path: Path, body: str) -> Path:
    src = tmp_path / "src" / "frontend" / "pages" / "main"
    src.mkdir(parents=True, exist_ok=True)
    target = src / "SampleView.tsx"
    target.write_text(body, encoding="utf-8")
    return target


def test_icon_only_button_passes_without_errors_or_warnings(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { Play } from 'lucide-react';
import { BaseButton } from '@ultrst-armada/floks/ui';
export function SampleView() {
  return <BaseButton size="sm" label="Play" icon={<Play size={14} />} />;
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    rule_ids = [v.rule_id for v in result.violations]
    assert "button-text-label-forbidden" not in rule_ids
    assert "button-text-label-override-warning" not in rule_ids
    assert result.passed


def test_inline_button_text_without_override_fails_with_error(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { BaseButton } from '@ultrst-armada/floks/ui';
export function SampleView() {
  return <BaseButton size="sm">Play</BaseButton>;
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    errors = [v for v in result.violations if v.rule_id == "button-text-label-forbidden" and v.severity == "error"]
    assert len(errors) == 1
    assert not result.passed


def test_allow_text_label_override_passes_with_warning(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { BaseButton } from '@ultrst-armada/floks/ui';
export function SampleView() {
  return <BaseButton size="sm" allowTextLabel>Reconnect</BaseButton>;
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    errors = [v for v in result.violations if v.rule_id == "button-text-label-forbidden"]
    warnings = [v for v in result.violations if v.rule_id == "button-text-label-override-warning" and v.severity == "warning"]
    assert errors == []
    assert len(warnings) == 1
    assert result.passed
