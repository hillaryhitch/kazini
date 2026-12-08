#!/bin/sh
# The same policy as opencode-egress.nft for hosts that use iptables. Run as root on the Docker host.
# Usage: RUNTIME_ADDR=172.20.0.10 INTERNAL_NET=172.20.0.0/24 DNS_RESOLVER=172.20.0.2 LITELLM_ADDR=10.0.5.20 \
#        ALLOWED_ADDRS="151.101.0.0/16" sh infra/network/opencode-egress.iptables.sh
# Rules go into DOCKER-USER, which Docker evaluates before its own forwarding rules.
set -eu
: "${RUNTIME_ADDR:?set RUNTIME_ADDR}" "${INTERNAL_NET:?set INTERNAL_NET}" "${DNS_RESOLVER:?set DNS_RESOLVER}"
CHAIN=KAZINI_RUNTIME_EGRESS
iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"
iptables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A "$CHAIN" -d "$INTERNAL_NET" -j ACCEPT
iptables -A "$CHAIN" -d "$DNS_RESOLVER" -p udp --dport 53 -j ACCEPT
[ -n "${LITELLM_ADDR:-}" ] && iptables -A "$CHAIN" -d "$LITELLM_ADDR" -p tcp -m multiport --dports 443,4000 -j ACCEPT
for a in ${ALLOWED_ADDRS:-}; do iptables -A "$CHAIN" -d "$a" -p tcp -m multiport --dports 80,443 -j ACCEPT; done
iptables -A "$CHAIN" -m limit --limit 5/min -j LOG --log-prefix "kazini-runtime-egress-drop: "
iptables -A "$CHAIN" -j DROP
iptables -C DOCKER-USER -s "$RUNTIME_ADDR" -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER -s "$RUNTIME_ADDR" -j "$CHAIN"
echo "installed $CHAIN for $RUNTIME_ADDR"
