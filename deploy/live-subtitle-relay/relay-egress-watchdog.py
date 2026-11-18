#!/usr/bin/env python3
"""Detect and repair lost relay-only WireGuard egress.

Usage (root): relay-egress-watchdog.py check | repair

`check` reports the egress state and exits 1 when it is unhealthy. `repair`
does the same check and, when unhealthy, restarts the egress unit and starts
the relay again. A deliberately stopped egress unit is left alone.

The tunnel can look alive while the relay bypasses it: a systemd-networkd
restart removes policy rules it does not own, including the direct-egress
block. The check therefore covers the interface, the table routes and both
rules per address family, not only the handshake. Output never contains keys,
addresses or endpoints.
"""
import json
import pwd
import subprocess
import sys
import time

# Keep in step with relay-wireguard.py, which owns this state.
interface = 'ssrelaywg'
table = '18790'
route_priority = 18790
block_priority = 18791
egress_unit = 'live-subtitle-relay-egress.service'
relay_unit = 'live-subtitle-relay.service'
# PersistentKeepalive keeps a working tunnel re-handshaking about every two
# minutes, so an older handshake means the peer is unreachable.
handshake_limit_seconds = 300
# A fresh interface has no handshake yet; give it time before judging.
settle_seconds = 120


def command(*args):
    return subprocess.run(args, check=False, capture_output=True, text=True)


def unit_property(unit, name):
    return command('systemctl', 'show', unit, '--property', name, '--value').stdout.strip()


def rule_present(rules, priority, uid, expected):
    return any(item.get('priority') == priority
               and item.get('uid_start') == uid and item.get('uid_end') == uid
               and all(str(item.get(key)) == value for key, value in expected.items())
               for item in rules)


def routing_problem(uid):
    if command('ip', 'link', 'show', interface).returncode != 0:
        return 'interface-missing'
    for family in ['-4', '-6']:
        label = 'ipv' + family[-1]
        rules = command('ip', family, '-json', 'rule', 'show')
        routes = command('ip', family, '-json', 'route', 'show', 'table', table)
        try:
            rules = json.loads(rules.stdout)
            routes = json.loads(routes.stdout) if routes.returncode == 0 else []
        except ValueError:
            return 'unreadable-routing-state-' + label
        if not rule_present(rules, block_priority, uid, {'action': 'prohibit'}):
            return 'direct-egress-block-missing-' + label
        if not rule_present(rules, route_priority, uid, {'table': table}):
            return 'relay-route-rule-missing-' + label
        if not any(item.get('dst') == 'default' and item.get('dev') == interface for item in routes):
            return 'tunnel-route-missing-' + label
    return None


def handshake_problem():
    monotonic = unit_property(egress_unit, 'ActiveEnterTimestampMonotonic')
    if not monotonic.isdigit() or time.monotonic() - int(monotonic) / 1e6 < settle_seconds:
        return None
    result = command('wg', 'show', interface, 'latest-handshakes')
    stamps = [line.split()[-1] for line in result.stdout.splitlines() if line.split()]
    if result.returncode != 0 or len(stamps) != 1 or not stamps[0].isdigit():
        return 'handshake-unreadable'
    if int(stamps[0]) == 0:
        return 'handshake-never'
    if time.time() - int(stamps[0]) > handshake_limit_seconds:
        return 'handshake-stale'
    return None


def diagnose():
    state = unit_property(egress_unit, 'ActiveState')
    if state == 'inactive':
        return None, 'egress unit is stopped; leaving it alone'
    if state == 'failed':
        return 'egress-unit-failed', None
    if state != 'active':
        return None, 'egress unit is ' + (state or 'in an unknown state') + '; not judging it mid-transition'
    uid = pwd.getpwnam('live-subtitle-relay').pw_uid
    return routing_problem(uid) or handshake_problem(), None


if len(sys.argv) != 2 or sys.argv[1] not in ['check', 'repair']:
    print('Usage: relay-egress-watchdog.py check | repair')
    sys.exit(2)
problem, note = diagnose()
if problem is None:
    print('Relay egress ' + (note or 'healthy') + '.')
    sys.exit(0)
print('Relay egress unhealthy: ' + problem + '.')
if sys.argv[1] == 'check':
    sys.exit(1)
restart = command('systemctl', 'restart', egress_unit)
if restart.returncode != 0:
    print('Egress restart failed; relay stays stopped behind its dependency.')
    sys.exit(1)
# PartOf restarts the relay with the egress unit; the explicit start covers a
# relay that the lost dependency had already stopped.
if unit_property(relay_unit, 'UnitFileState') == 'enabled':
    command('systemctl', 'start', relay_unit)
remaining = routing_problem(pwd.getpwnam('live-subtitle-relay').pw_uid)
if remaining:
    print('Egress restarted but still unhealthy: ' + remaining + '.')
    sys.exit(1)
print('Egress restarted; relay state=' + unit_property(relay_unit, 'ActiveState') + '.')
