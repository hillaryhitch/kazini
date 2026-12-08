# Network policy for the agent harnesses (OpenCode and Handsfree)

Both harnesses run model-driven shell commands. The command filter (`handsfree/policy.ts`, the OpenCode permission rules) is a
heuristic: it stops accidents and asks for approval, but it is NOT the security boundary. The boundary is the container and its
network policy. This file says what is enforced, where, and how to check it.

## What is enforced

| Layer | What it does | Files |
|---|---|---|
| Child environment | The harness gets a minimal env, no cloud credentials, and only its per-run LiteLLM virtual key (as `KZ_HF_LLM_KEY` for Handsfree). `HTTP(S)_PROXY` points at the Kazini egress proxy. | `handsfree/config.ts`, `opencode/` |
| In-process allow-list proxy | Kazini starts a per-run proxy that only passes allowed hosts (the LiteLLM host plus approved ones). Cooperative: a process that ignores the proxy variables is not stopped by this layer. | `opencode/egress.ts` |
| Upstream proxy (compose) | squid with `allowed-hosts.txt`; the runtime has no route except through it. | `infra/network/squid.conf`, `docker-compose.egress.yml` |
| Hard limit (compose) | The runtime container sits on an `internal` network, so there is no default route; nft rules are provided for host-level enforcement. | `infra/network/opencode-egress.nft` |
| Hard limit (Kubernetes) | `NetworkPolicy`: default-deny egress for runtime pods, allow DNS, the proxy, the API and LiteLLM only. | `infra/k8s/runtime-networkpolicy.yaml` |

A proxy alone is not sufficient: any binary can open a raw socket and skip `HTTP_PROXY`. Only the container network policy
(no route / default-deny egress) makes the limit hard. Deploy with one of the two hard-limit layers.

## Honest limits

- Command classification is a heuristic (quoting, here-documents, `eval`, `python -c` and similar can hide intent). Treat it as a
  seat belt. Deny/ask decisions are logged to the trail; allow decisions are not proof of safety.
- Allowed hosts are the exception list. Anything on it can receive data the agent can read, so keep it short.
- The Handsfree run can edit its own `transcript.json` inside its session directory. This is accepted: the directory is
  destroyed after the run, and the audit copy is the exported call trace, written by Kazini from the journal after the process ends.
- Neither the compose nor the k8s files were applied in the build sandbox (no Docker daemon, no cluster). They are validated for
  syntax only.

## How to verify (needs the real environment)

```
scripts/verify-egress.sh compose   # starts the stack, tries allowed and blocked hosts and a raw socket from the runtime container
scripts/verify-egress.sh k8s       # same against the cluster with the NetworkPolicy applied (needs kubectl)
```

Each exits 2 with "CANNOT RUN" if its prerequisites (a Docker daemon, kubectl) are missing, 1 if a blocked destination was
reachable, 0 only when every probe behaved. Do not treat exit 2 as a pass.

Related loud-failing checks: `scripts/build-images.sh` (image with both harnesses), `scripts/smoke-litellm.sh` (one real run per
harness), `scripts/verify-handsfree-litellm.mjs` (Messages vs chat on LiteLLM), `scripts/smoke-kms.sh` (real AWS KMS).
