# Host stats

The top bar shows CPU, memory and disk of the machine ghostdev runs on. It can show a second group, "host", for another machine, typically the hypervisor under a VM or container. There are two ways to provide it. Both are off by default. If the source fails, the host group is hidden and the node details say host stats are unavailable.

Results are cached for 5 seconds, and a call that takes more than 8 seconds counts as failed.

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

A minimal module that reports another directory's filesystem next to this machine's load and memory:

```js
// /opt/ghostdev-local/host-stats.js
const os = require('os');
const { statfs } = require('fs/promises'); // Node 18.15 or newer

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
