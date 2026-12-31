<!-- The Spanish README.md. Change both together: server/test/docs.test.js compares their sections, commands, pictures and links. -->
<div align="center">

<img src="web/brand/app-icon.svg" alt="" width="88">

# ghostdev

**Terminales y agentes de programación en una sola ventana.**

Ejecuta Claude Code, Codex, Gemini CLI y otros agentes de línea de comandos en tu propia máquina, cada tarea en su propio worktree de git. Manéjalos desde un navegador, una ventana de escritorio o un teléfono. Siguen trabajando cuando la cierras.

[![CI](https://github.com/hacktheghost/ghostdev/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hacktheghost/ghostdev/actions/workflows/ci.yml)
[![Versión](https://img.shields.io/github/v/release/hacktheghost/ghostdev?include_prereleases&label=release)](https://github.com/hacktheghost/ghostdev/releases)
[![Licencia: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Inicio rápido](#inicio-rápido) · [Funciones](#funciones) · [Estado](#estado) · [Documentación](docs/README.md) · [Cambios](CHANGELOG.md) · [English](README.md)

</div>

![Un espacio de trabajo: la terminal con las pruebas en verde y, al lado, los cambios de su rama](docs/images/workspace.webp)

La documentación enlazada está en inglés.

## Para quién es

- **Usas más de un agente a la vez** y quieres ver de un vistazo cuál trabaja, cuál ha terminado y cuál te espera.
- **Quieres tus agentes en tu propia máquina o servidor**, con tus archivos, tus claves y las suscripciones que ya tienes. ghostdev no llama a ningún modelo por su cuenta ni te pide crear una cuenta.
- **Te levantas del escritorio.** Las mismas sesiones están en el teléfono.

No es un entorno aislado: un agente trabaja con los permisos del usuario que lo ejecuta. [Qué está protegido y qué no](docs/SECURITY.md).

## Inicio rápido

Tres maneras de ejecutarlo. Todas escuchan solo en `127.0.0.1`.

### Servidor o equipo con Linux

Necesita systemd, `apt`, `dnf` o `pacman`, y Node.js 20 o posterior. El instalador configura ttyd, nginx, tmux, git y ghostdev como servicios; los agentes que uses los instalas tú, para el usuario dueño de las sesiones.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
sudo ./install/install.sh --user "$USER" --dry-run   # muestra lo que cambiaría
sudo ./install/install.sh --user "$USER"
```

Abre <http://127.0.0.1:7680>. Para actualizar: `git pull` y después `sudo ./install/install.sh`; recuerda tus opciones. Para quitarlo: `sudo ./install/install.sh --uninstall`, que conserva tus ajustes y tu estado.

### Docker

Necesita Docker con Compose 2.24 o posterior. La imagen se construye en tu máquina, con Claude Code dentro. Nadie ha ejecutado aún la imagen de la 3.0; el camino probado es el instalador de Linux.

```bash
git clone https://github.com/hacktheghost/ghostdev.git
cd ghostdev
docker compose up -d --build
```

Abre <http://127.0.0.1:7680>. Tus archivos e inicios de sesión se guardan en el volumen `ghostdev-home`, y el estado de ghostdev en `ghostdev-state`.

### Aplicación de escritorio (Windows, Linux)

Una **versión preliminar sin firmar**. Descárgala de [Releases](https://github.com/hacktheghost/ghostdev/releases); trae su propio Node y su propio anfitrión de terminales. En Windows no necesita WSL ni administrador.

| Sistema | Archivo |
|---|---|
| Windows 10 y 11, x64 | `ghostdev_<version>_x64-setup.exe` |
| Debian 12, Ubuntu 22.04 o posterior | `.deb` |
| Fedora y otros con RPM | `.rpm` |
| Otro Linux, x86-64 con glibc 2.35 o posterior | `.AppImage` |

Windows dirá que no conoce al editor. Antes de seguir, compara el archivo con el `SHA256SUMS` de la misma versión: [qué esperar y cómo comprobarlo](desktop/README.md#what-windows-says-about-an-unsigned-installer).

### Desde otra máquina

Esto es una shell remota: quien llegue a ella puede ejecutar comandos como tú. Mantenla en una VPN, ponla detrás de [un proxy con inicio de sesión y HTTPS](docs/reverse-proxy.md), activa [el inicio de sesión integrado](docs/configuration.md#built-in-sign-in) o empareja un teléfono mediante [un relay tuyo](docs/remote-access.md). Nunca expongas el puerto directamente.

## Funciones

### Agentes y sesiones

- **Un worktree y una rama por tarea**, para que los agentes no se pisen, con un comando de preparación y copia de archivos ignorados como `.env`. [Espacios de trabajo](docs/workspaces.md)
- **Claude Code, Codex, Gemini CLI, opencode, GitHub Copilot CLI, Qwen Code, Kiro CLI, Pi, Antigravity CLI**, una shell normal o cualquier comando tuyo.
- **Un estado por sesión**: trabajando, esperándote, pidiendo permiso, terminada, fallida. [Cómo se sabe](docs/claude-status.md)
- **Revisa donde está el trabajo**: diffs, preparar por archivo, bloque o línea, notas al agente en una línea, commits, pull requests e issues. [Pull requests](docs/pull-requests-and-issues.md)
- **El mismo prompt a varios agentes**, comparados lado a lado; trabajo que pasa de un agente a otro. [Traspasos](docs/handoff.md)
- **Comprobaciones, puntos de control y una cronología**: un comando que dice cuándo el trabajo está hecho, y archivos a los que puedes volver. [Comprobaciones e historial](docs/checks-and-history.md)
- **Un navegador y un panel de bases de datos** que los agentes usan mientras miras. [Navegador](docs/agent-browser.md), [bases de datos](docs/database-panel.md)

![El diff de un archivo, con lo que cambió dentro de cada línea](docs/images/review.webp)

### Equipos y empresas

- **Equipos**: un grupo con nombre y roles. Quien lidera divide la misión, delega y responde del resultado. [Equipos](docs/crews.md)
- **Empresas**: equipos como departamentos con objetivos permanentes, y una dirección que propone qué hace cada uno. Tú apruebas o le pones límites: presupuestos, horas de silencio, un interruptor que lo para todo. [Empresas](docs/companies.md)
- **Un tablero de tareas, mensajes y automatizaciones** por horario, por eventos de GitHub o por webhook. [Automatizaciones](docs/automation-triggers.md)

![Un equipo en una misión: quién hace qué y quién te espera](docs/images/crew.webp)

![Una empresa: el plan de la dirección espera aprobación](docs/images/company.webp)

### Escritorio y teléfono

- **Teléfono**: la interfaz adaptada a una pantalla estrecha, con barra de teclas para la terminal, vista de chat y notificaciones; se instala como aplicación web. [En un teléfono](docs/mobile.md)
- **Aplicación de escritorio** para Windows y Linux, cuyas sesiones sobreviven a la ventana. [Escritorio](desktop/README.md)
- **Varias máquinas** en una barra lateral, por HTTPS o SSH. [Máquinas](docs/machines.md)
- Inglés, español, portugués y francés.

<p align="center">
<img src="docs/images/phone-list.webp" alt="Teléfono: los espacios de trabajo y el estado de cada agente" width="250">
<img src="docs/images/phone-terminal.webp" alt="Teléfono: una terminal con la barra de teclas" width="250">
<img src="docs/images/phone-crew.webp" alt="Teléfono: un equipo en una misión" width="250">
</p>

### Proveedores y MCP

- **Proveedores de modelos**: DeepSeek, Kimi, Z.ai, OpenRouter, Ollama, LM Studio o una dirección compatible, usados como un agente más, con lo que costó cada sesión y topes diarios y mensuales. [Proveedores](docs/providers.md)
- **Concentrador MCP**: un servidor anotado una vez llega a los agentes de los proyectos que elijas, y las herramientas que cambian algo esperan tu sí. [Concentrador MCP](docs/mcp-hub.md)
- **Complementos**: temas, paneles, skills y servidores MCP. [Complementos](docs/plugins.md)

![Un proveedor de modelos: saldo, gasto por día y topes](docs/images/providers.webp)

### Seguridad

- **Roles**: invita a otras personas a los proyectos que elijas como Viewer, que solo mira, o Editor, que tiene tu shell. [Compartir](docs/sharing.md)
- **Protector de recursos**: vigila memoria y procesador, y retiene o pausa agentes antes de que la máquina se quede sin ellos. [Protector de recursos](docs/machine-guard.md)
- **Sin telemetría.** Cada petición que sale de tu máquina, qué lleva y cómo apagarla: [una lista](docs/legal/data-flows.md).
- **Revisado**: la [auditoría de seguridad](docs/security/audit-v3.md) y [una revisión posterior](docs/review/2026-12-29-security-review.md) están publicadas, con lo que encontraron.

![El protector de recursos: memoria, procesador y lo que usa cada agente](docs/images/machine.webp)

## Estado

**La 3.0 es una versión preliminar: utilizable, probada automáticamente y todavía no demostrada en muchas manos.**

| | |
|---|---|
| Probado en cada cambio | El servidor en Linux y Windows, la lógica de la interfaz, el instalador |
| Visto funcionar | La interfaz en Chromium de escritorio, casi siempre con agentes de prueba |
| Aún sin probar | Teléfonos y tabletas reales, Safari, Firefox, lectores de pantalla, varios agentes reales de principio a fin |
| Sin firmar | Los instaladores de escritorio. No hay versión para macOS |

[docs/status.md](docs/status.md) lo dice función por función. [ROADMAP.md](ROADMAP.md) dice qué viene después.

Las imágenes son la interfaz real en un servidor de demostración con proyectos inventados; los agentes que aparecen son sustitutos ([cómo se hacen](docs/images/README.md)).

## Cómo funciona

```mermaid
flowchart LR
  you[Navegador, ventana de escritorio o teléfono] --> nginx
  nginx --> ui[Interfaz<br/>web/]
  nginx --> ttyd --> tmux
  nginx --> server[Servidor<br/>server/]
  server --> tmux[sesiones de tmux]
  tmux --> agents[Agentes y shells<br/>un worktree cada uno]
  agents -- comando ghostdev, hooks --> server
```

Un servidor Node sin dependencias, una interfaz en HTML, CSS y JavaScript sin compilación, y tmux, gracias al cual las sesiones sobreviven al navegador y al servidor. La aplicación de escritorio tiene un anfitrión de sesiones en Rust en lugar de tmux, ttyd y nginx. [ARCHITECTURE.md](ARCHITECTURE.md)

## Ayuda y contribuciones

- **Documentación**: [el índice](docs/README.md), en el orden que necesita quien llega.
- **Algo va mal**: [Soporte](docs/SUPPORT.md) dice qué enviar. Un problema de seguridad va [por otro camino](SECURITY.md).
- **Quieres cambiar algo**: [CONTRIBUTING.md](CONTRIBUTING.md) tiene los comandos, el estilo y cómo se prueban los cambios. Aquí todos siguen el [código de conducta](CODE_OF_CONDUCT.md).

## Licencia

[MIT](LICENSE). Lo que ghostdev lleva de otros, con cada licencia: [NOTICES.txt](server/data/NOTICES.txt), también en **Ajustes, Acerca de**. Se apoya en [tmux](https://github.com/tmux/tmux), [ttyd](https://github.com/tsl0922/ttyd), [nginx](https://nginx.org) y [Tauri](https://tauri.app). Las imágenes de otros están acreditadas para los [fondos](web/assets/backgrounds/CREDITS.md) y los [retratos](web/assets/crew/CREDITS.md). Los nombres y logotipos de otros productos son de sus dueños, que no participan en ghostdev ([marcas](docs/brand-assets.md)).
