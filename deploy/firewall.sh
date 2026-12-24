#!/bin/sh
# Stops the containers from opening connections to this machine or to private
# networks, such as a cloud's metadata service. DNS stays allowed.
set -eu
bridge=br-blesus

rule() {
    chain=$1
    shift
    iptables -C "$chain" "$@" 2>/dev/null || iptables -I "$chain" "$@"
}

for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
    rule DOCKER-USER -i "$bridge" ! -o "$bridge" -d "$net" -m conntrack --ctstate NEW -j DROP
done
rule INPUT -i "$bridge" -m conntrack --ctstate NEW -j DROP

# Inserted last so they're checked first: some hosts' DNS server is private.
for protocol in udp tcp; do
    rule DOCKER-USER -i "$bridge" -p "$protocol" --dport 53 -j RETURN
done
