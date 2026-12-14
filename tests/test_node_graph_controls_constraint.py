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
    target = src / "GraphView.tsx"
    target.write_text(body, encoding="utf-8")
    return target


def test_clean_node_graph_with_details_panel_passes(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { FrnlEditableNodeGraph } from '@ultrst-armada/floks/canvas-ui';
export function GraphView({ nodes, edges }: any) {
  return (
    <FrnlEditableNodeGraph
      nodes={nodes}
      edges={edges}
      renderNodeDetails={(node, helpers) => <div />}
    />
  );
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    rule_ids = [v.rule_id for v in result.violations]
    assert "node-graph-floating-toolbar-forbidden" not in rule_ids
    assert "node-graph-external-controls-warning" not in rule_ids
    assert result.passed


def test_graph_toolbar_fails_with_error(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { GraphToolbar } from '@ultrst-armada/floks/canvas-ui';
export function GraphView({ settings }: any) {
  return <GraphToolbar settings={settings} />;
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    errors = [
        v for v in result.violations
        if v.rule_id == "node-graph-floating-toolbar-forbidden" and v.severity == "error"
    ]
    assert len(errors) == 1
    assert not result.passed


def test_floating_top_overlay_and_external_node_controls_are_flagged(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { FrnlEditableNodeGraph } from '@ultrst-armada/floks/canvas-ui';
import { BaseButton } from '@ultrst-armada/floks/ui';
import { Minus } from 'lucide-react';
export function GraphView({ nodes, edges }: any) {
  return (
    <section style={{ position: 'relative' }}>
      <div style={{ position: 'absolute', top: 12, left: 12, zIndex: 80 }}>
        <BaseButton label="Decrease selector outputs" icon={<Minus size={12} />} />
        <MidiInputControls />
      </div>
      <FrnlEditableNodeGraph nodes={nodes} edges={edges} />
    </section>
  );
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    errors = [
        v for v in result.violations
        if v.rule_id == "node-graph-floating-toolbar-forbidden" and v.severity == "error"
    ]
    warnings = [
        v for v in result.violations
        if v.rule_id == "node-graph-external-controls-warning" and v.severity == "warning"
    ]
    assert len(errors) >= 1
    assert len(warnings) >= 1
    assert not result.passed


def test_viewport_persistence_override_emits_warning(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { FrnlEditableNodeGraph } from '@ultrst-armada/floks/canvas-ui';
export function GraphView({ nodes, edges }: any) {
  return (
    <FrnlEditableNodeGraph
      nodes={nodes}
      edges={edges}
      persistViewport={false}
    />
  );
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    warnings = [
        v for v in result.violations
        if v.rule_id == "node-graph-viewport-persistence-override-warning" and v.severity == "warning"
    ]
    assert len(warnings) == 1
    assert result.passed


def test_viewport_persistence_default_and_key_produce_no_warning(tmp_path: Path) -> None:
    _write_component(
        tmp_path,
        """
import { FrnlEditableNodeGraph } from '@ultrst-armada/floks/canvas-ui';
export function GraphView({ nodes, edges }: any) {
  return (
    <FrnlEditableNodeGraph
      nodes={nodes}
      edges={edges}
      viewportPersistenceKey="kone:song:1"
    />
  );
}
""",
    )
    result = MODULE.validate_ui_and_themes(tmp_path)
    warnings = [
        v for v in result.violations
        if v.rule_id == "node-graph-viewport-persistence-override-warning"
    ]
    assert len(warnings) == 0
    assert result.passed
