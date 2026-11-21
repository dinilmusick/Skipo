"""Native-only TLS capability extension for the packaged UDP desktop peer.

No import of Node networking into Fetch/browser/serverless entrypoints.
"""
from pathlib import Path


def enhance_template(base: str) -> str:
    """Preserve the reviewed discovery adapter, adding optional paired endpoint metadata.

    Drift in the upstream generator is a hard failure, not a silent no-op.
    """
    changes = (
        (
            "  if (!value || value.kind !== BEACON_KIND ||",
            "  if (!isPrivatePeerIp(address) || !value || value.kind !== BEACON_KIND ||",
        ),
        (
            "  return { appId: value.appId, instanceId: value.instanceId,\n    observedAddress: address, lastSeen: now, trusted: false };",
            "  if (value.capabilityPort !== undefined && !validPort(value.capabilityPort)) return null;\n"
            "  return { appId: value.appId, instanceId: value.instanceId,\n"
            "    observedAddress: address, capabilityPort: value.capabilityPort ?? null,\n"
            "    lastSeen: now, trusted: false };",
        ),
        (
            "peerTtlMs = 20000, onPeer = () => {} } = {}) {",
            "peerTtlMs = 20000, capabilityPort = null, onPeer = () => {} } = {}) {",
        ),
        (
            "        typeof onPeer !== 'function') {",
            "        (capabilityPort !== null && !validPort(capabilityPort)) ||\n"
            "        typeof onPeer !== 'function') {",
        ),
        (
            "    this.peerTtlMs = peerTtlMs;\n    this.onPeer = onPeer;",
            "    this.peerTtlMs = peerTtlMs;\n    this.capabilityPort = capabilityPort;\n"
            "    this.onPeer = onPeer;",
        ),
        (
            "      instanceId: this.instanceId, sentAt: Date.now(),",
            "      instanceId: this.instanceId, sentAt: Date.now(),\n"
            "      ...(this.capabilityPort === null ? {} : { capabilityPort: this.capabilityPort }),",
        ),
    )
    for old, new in changes:
        if base.count(old) != 1:
            raise ValueError("Canonical desktop discovery template changed; review native extension anchors")
        base = base.replace(old, new, 1)
    return base + "\n" + Path(__file__).with_suffix(".mjs").read_text(encoding="utf-8")