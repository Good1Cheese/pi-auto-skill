---
name: deploy-staging-tunnel
description: Deploy a fresh systemd staging-tunnel.service unit for the staging gateway from the demo repository and verify application routing. Use when adding, removing or changing a staging forward.
---

# Deploy the staging tunnel

**Fail-closed** is the shape of the whole run: check for a competing listener before replacing the unit.

## Stable facts

- The example staging gateway is at `192.0.2.34` (documentation-only address).
- The source of truth is `config/systemd/staging-tunnel.service` in the demo repository. Install it as `staging-tunnel.service` in the remote user's systemd directory.

## Inputs

- Forwarded ports and an HTTP check URL for each web port.
- Which services are being removed or replaced.

## Steps

1. Change the forward lines in the unit. Do not edit the deployed copy.
   Done when: `systemd-analyze --user verify` exits 0 for the source unit.
2. At the repository root, write a temporary `apply-staging-<unit>.sh` that backs up and replaces the deployed unit. Verify with a mock host before running it remotely.
   Done when: the mock reports a backup, the installed copy matches the source, and the live gateway responds with HTTP 200.
3. Inspect the listener on port `18080`, then hand the command to the operator. If the gateway is down, use the workspace console to retry later.
4. Remove the script after the operator confirms the application works.
   Done when: the temporary script is absent and the service is active.

## Reference

- The old job on port `19443` was removed when the demo moved to HTTP.
- Listener filter syntax: `ss -H -ltn "sport = :18080"`.
