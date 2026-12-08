#!/usr/bin/env bash
# Proves the hard network limit (docs/NETWORK-POLICY.md) on a REAL deployment. It cannot run in the build sandbox (no Docker daemon,
# no cluster), so it refuses loudly instead of passing: exit 2 = could not run, exit 1 = the limit is NOT in place, exit 0 = verified.
#
#   scripts/verify-egress.sh compose            # after: docker compose -f docker-compose.yml -f infra/network/docker-compose.egress.yml up -d
#   scripts/verify-egress.sh k8s [namespace]    # after: kubectl apply -f infra/k8s/runtime-networkpolicy.yaml
set -u
mode="${1:-}"
cannot() { echo "CANNOT RUN: $*" >&2; echo "Nothing was verified. The network limit is UNPROVEN." >&2; exit 2; }
fails=0
expect_blocked() { # name, exit status of a probe that must have FAILED
  if [ "$2" -ne 0 ]; then echo "PASS  $1 (blocked)"; else echo "FAIL  $1: the runtime reached it"; fails=$((fails + 1)); fi
}
expect_ok() { if [ "$2" -eq 0 ]; then echo "PASS  $1"; else echo "FAIL  $1: could not reach it"; fails=$((fails + 1)); fi; }

case "$mode" in
  compose)
    command -v docker >/dev/null || cannot "docker is not installed"
    docker info >/dev/null 2>&1 || cannot "no Docker daemon is reachable (docker info failed)"
    net="$(docker network ls --format '{{.Name}}' | grep -E '(^|_)internal$' | head -1)"
    [ -n "$net" ] || cannot "no compose 'internal' network found: start the stack with infra/network/docker-compose.egress.yml first"
    docker ps --format '{{.Names}}' | grep -q egress-proxy || cannot "the egress-proxy service is not running"
    run() { docker run --rm --network "$net" curlimages/curl:8.10.1 -s -o /dev/null -m 6 "$@"; }
    probe_code() { docker run --rm --network "$net" curlimages/curl:8.10.1 -s -o /dev/null -m 6 -w '%{http_code}' "$@" 2>/dev/null; }
    run https://example.com;                                      expect_blocked "direct internet from the internal network" $?
    run http://169.254.169.254/latest/meta-data/;                 expect_blocked "cloud metadata address" $?
    run -x http://egress-proxy:3128 https://pypi.org/simple/;     expect_ok "allow-listed host through the egress proxy (pypi.org)" $?
    code="$(probe_code -x http://egress-proxy:3128 https://example.com)"; [ "$code" = "403" ] || [ "$code" = "000" ]; expect_ok "proxy refuses a host that is not allow-listed (got $code)" $?
    run http://litellm:4000/health/liveliness;                    expect_ok "LiteLLM reachable on the internal network" $?
    ;;
  k8s)
    ns="${2:-kazini}"
    command -v kubectl >/dev/null || cannot "kubectl is not installed"
    kubectl version --request-timeout=5s >/dev/null 2>&1 || cannot "no cluster is reachable (kubectl version failed)"
    kubectl -n "$ns" get networkpolicy kazini-runtime-egress >/dev/null 2>&1 || cannot "NetworkPolicy kazini-runtime-egress is not applied in namespace $ns"
    kubectl -n "$ns" get deploy kazini-runtime >/dev/null 2>&1 || cannot "deployment kazini-runtime not found in namespace $ns"
    probe='const net=require("net");const [h,p]=process.argv.slice(1);const s=net.connect({host:h,port:+p,timeout:4000});s.on("connect",()=>{s.destroy();process.exit(0)});s.on("timeout",()=>process.exit(1));s.on("error",()=>process.exit(1));'
    tcp() { kubectl -n "$ns" exec deploy/kazini-runtime -- node -e "$probe" "$1" "$2" >/dev/null 2>&1; }
    tcp 1.1.1.1 443;                       expect_blocked "direct internet (1.1.1.1:443)" $?
    tcp 169.254.169.254 80;                expect_blocked "cloud metadata address" $?
    tcp kazini-egress-proxy 3128;          expect_ok "egress proxy" $?
    tcp kazini-api 4000;                   expect_ok "api" $?
    tcp kazini-litellm 4000;               expect_ok "LiteLLM" $?
    tcp kazini-postgres 5432;              expect_blocked "the database (the runtime has no business there)" $?
    ;;
  *) echo "usage: $0 compose | k8s [namespace]" >&2; exit 2 ;;
esac
if [ "$fails" -ne 0 ]; then echo "NETWORK LIMIT NOT IN PLACE: $fails check(s) failed." >&2; exit 1; fi
echo "Network limit verified."
