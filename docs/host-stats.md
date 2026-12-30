# Host stats

One **machine** model: the VM or host ghostdev runs on, and — when a provider is configured — the
node under it (typically the hypervisor), plus this guest as the node sees it. The top bar shows
compact meters for the VM with the node beside them in the same look; one panel details both (CPU,
memory, disk, load, uptime, temperature where known, and which resource is the constraint right
now). On a phone the bar shows only what is in trouble; the rest is in the panel.

Both groups share one refresh loop (every 5 s while the page is visible), the same thresholds and
colours (65 % amber, 85 % red), the same number formatting, and the same staleness handling: each
group says "updated N s ago" and greys out when its source goes stale. If the node source fails,
the last good numbers stay, greyed and marked unreachable — never an error in the bar. With no
provider, there is just the VM. The old `ct` / `host` / `ips` API fields are unchanged.

There are two ways to provide the node. Both are off by default. Results are cached for 5 seconds,
and a call that takes more than 8 seconds counts as failed. The Proxmox token is only ever sent as
the API authorization header; it is never logged nor returned.

## Proxmox VE (built in)

Uses a read-only API token. On the Proxmox host:

```bash
pveum user add ghostdev@pve
pveum acl modify / --users ghostdev@pve --roles PVEAuditor
pveum user token add ghostdev@pve stats --privsep 0     # prints the secret once
```

Then configure ghostdev:

```ini
GHOSTDEV_PROXMOX_ENABLED=true
GHOSTDEV_PROXMOX_HOST=192.0.2.10
GHOSTDEV_PROXMOX_TOKEN_ID=ghostdev@pve!stats
GHOSTDEV_PROXMOX_TOKEN_SECRET=00000000-0000-0000-0000-000000000000
# GHOSTDEV_PROXMOX_NODE=pve
```

Apply with `docker compose up -d`, or `sudo systemctl restart ghostdev-stats` for a native install.

- The API is reached at `https://<host>:8006`.
- Without `GHOSTDEV_PROXMOX_NODE`, the first node in the API's list is used. Set it on a cluster.
- The TLS certificate is **not verified**, because Proxmox ships a self-signed one. Someone able to intercept that connection could capture the token. Keep the token read-only and use a trusted network.

## Your own module

Set `GHOSTDEV_HOST_STATS_MODULE` to the absolute path of a JavaScript file that exports `async hostStats()`. It replaces the Proxmox provider when both are configured.

`hostStats()` must resolve to:

| Field | Type | |
|---|---|---|
| `cpu` | number, 0 to 100 | required |
| `mem` | `{ used, total }` in bytes | required |
| `disk` | `{ used, total }` in bytes | required |
| `node` | string | optional, shown in the details |
| `ip` | string | optional, shown as the host IP |
| `load` | `[1, 5, 15]` | optional, shown in the details |
| `uptime` | number, seconds | optional |
| `temp` | number, °C | optional, shown where known |
| `guest` | `{ name, vmid, cpu, mem, disk, uptime }` | optional, this VM as the node sees it |

The built-in Proxmox provider fills `load`, `uptime` and `temp` from the node status, and `guest`
by matching this machine's hostname (or `GHOSTDEV_LABEL`) against the node's running VMs. A node
that refuses the VM list still gives its own stats.

A minimal module that reports another directory's filesystem next to this machine's load and memory:

```js
// /opt/ghostdev-local/host-stats.js
const os = require('os');
const { statfs } = require('fs/promises');

exports.hostStats = async () => {
  const disk = await statfs('/mnt/data');
  return {
    node: 'storage',
    cpu: Math.min(100, Math.round((os.loadavg()[0] / os.cpus().length) * 100)),
    mem: { used: os.totalmem() - os.freemem(), total: os.totalmem() },
    disk: { used: (disk.blocks - disk.bfree) * disk.bsize, total: disk.blocks * disk.bsize },
  };
};
```

```ini
GHOSTDEV_HOST_STATS_MODULE=/opt/ghostdev-local/host-stats.js
```

Restart the backend after changing the file; it is loaded once at startup. Errors are written to its log (`journalctl -u ghostdev-stats` or `docker logs ghostdev`).

The module runs inside the backend with its permissions. Keep it owned by root and not writable by the session user. In Docker, mount the file into the container and use the path inside the container:

```yaml
    volumes:
      - ghostdev-home:/home/ghost
      - ./host-stats.js:/opt/ghostdev-local/host-stats.js:ro
```
