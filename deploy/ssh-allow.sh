#!/bin/sh
# From the internet, only the addresses listed in /etc/blesus-ssh-allow reach
# SSH (one address or range per line). The Tailscale network always does. With
# no list, nothing is restricted.
#
# Locked out because your address changed? Use a Tailscale device or the cloud's
# serial console, correct the list, then: systemctl restart blesus-ssh-allow
set -eu
list=/etc/blesus-ssh-allow
[ -s "$list" ] || exit 0

for tables in iptables ip6tables; do
    $tables -N BLESUS-SSH 2>/dev/null || $tables -F BLESUS-SSH
    $tables -A BLESUS-SSH -i lo -j ACCEPT
    $tables -A BLESUS-SSH -i tailscale0 -j ACCEPT
done
while read -r address _ || [ -n "$address" ]; do
    case $address in
        '' | '#'*) continue ;;
        *:*) ip6tables -A BLESUS-SSH -s "$address" -j ACCEPT ;;
        *) iptables -A BLESUS-SSH -s "$address" -j ACCEPT ;;
    esac
done <"$list"
for tables in iptables ip6tables; do
    $tables -A BLESUS-SSH -j DROP
    $tables -C INPUT -p tcp --dport 22 -j BLESUS-SSH 2>/dev/null ||
        $tables -I INPUT -p tcp --dport 22 -j BLESUS-SSH
done
