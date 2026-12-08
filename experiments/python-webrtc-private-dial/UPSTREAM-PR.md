# Upstream contribution draft

## Proposed title

`fix(swarm): respect registered transports for relay multiaddrs`

## Summary

`Swarm.dial_peer()` currently drops every `/p2p-circuit` address before consulting `TransportManager`. That makes a registered relay-capable transport unusable through the normal Swarm dial path.

The Swarm already filters candidate addresses through `TransportManager.transport_for_dialing()`. Let that existing check decide whether a relay address is supported, rather than imposing a second, unconditional relay prohibition. This also unblocks the built-in `CircuitV2Transport`, whose `can_dial()` explicitly recognises `/p2p-circuit` and whose protocol list is `p2p-circuit`, when an application registers it with the manager.

The address-priority function also checks inner transport protocols before `p2p-circuit`. A relayed WebRTC address therefore receives direct-WebRTC priority. Treat any address containing `p2p-circuit` as a relay fallback before inspecting its other protocols.

## Changes

- Remove the unconditional relay-address filter from `Swarm.dial_peer()`.
- Preserve the existing supported-transport filter, which continues to reject relay addresses when no registered transport can dial them.
- Rank all circuit addresses as relay fallback priority 4, regardless of the transport protocols in the relay path.
- Add regression coverage for unsupported relay addresses, registered WebRTC and Circuit Relay transports, and direct-address preference when a relay address appears first in peerstore order.

## Scope

This changes explicit `Swarm.dial_peer()` address selection only. The auto-connector's existing direct-only candidate policy is intentionally unchanged.

## Validation

- py-libp2p v0.8.2 release tag: full `tests/core/network/test_swarm.py` — **23 passed**.
- py-libp2p v0.8.3 release tag: full `tests/core/network/test_swarm.py` — **25 passed**; the patch applies cleanly to the tag.
- Current upstream main: full `tests/core/network/test_swarm.py` — **25 passed**.
- Current upstream main: transport-manager, Circuit Relay v2, and enhanced-Swarm suites — **84 passed**.
- Downstream Mycelium Python peer suite against the patched v0.8.2 source — **91 passed, 1 skipped, 31 subtests passed**.
- Ruff check, Ruff format check, and `git diff --check` — passed.
- One pre-existing `websockets.legacy` deprecation warning appeared in pytest runs.

## Patch variants

- `py-libp2p-relay-aware-swarm.patch` targets v0.8.2, the version currently pinned by Mycelium.
- `py-libp2p-relay-aware-swarm-upstream.patch` targets the current upstream main branch / v0.8.3 source.

The patch was submitted against current `libp2p/py-libp2p` main. The PR includes the required numbered newsfragment.

Local upstream commit prepared on branch `fix/relay-aware-swarm-dial`:

- Commit: `3512142` (`fix(swarm): respect registered transports for relay multiaddrs`)
- Bundle: `py-libp2p-relay-aware-swarm.bundle` (verified; contains the branch and commit)
- Patch: `py-libp2p-relay-aware-swarm-upstream.patch`

Published successfully. The fork branch is `gazuag:fix/relay-aware-swarm-dial`, and pull request **https://github.com/libp2p/py-libp2p/pull/1646** is open. The PR contains `newsfragments/1646.bugfix.rst`.

## Live PR status (2026-12-04)

- PR #1646 remains **open**; it has not been merged.
- The Read the Docs build check passed.
- GitHub currently reports no other status checks for this PR; merge state is UNSTABLE until the required checks/review state is resolved.
- No merge or maintainer action has been taken.
