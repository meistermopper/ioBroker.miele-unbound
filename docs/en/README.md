<p align="center">
  <img src="admin/miele-unbound.png" alt="Logo" width="200" />
</p>

# ioBroker.miele-unbound

[![NPM version](https://img.shields.io/npm/v/iobroker.miele-unbound.svg)](https://www.npmjs.com/package/iobroker.miele-unbound)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)

*Read this in another language: [Deutsche Dokumentation](../de/README.md).*

A high-performance, local-first ioBroker adapter connecting modern **Miele@Home** appliances
directly over your local area network (LAN) without continuous cloud reliance.

By leveraging the local `MieleH256` / DOP2 protocol on port 80, `ioBroker.miele-unbound` provides
sub-second state updates, maximum privacy, and complete independence from internet outages or Miele
cloud rate limits. At the same time, it incorporates comprehensive device-type profiles and data point
definitions for over 30 appliance classes.

## Key Features

- **100% Local Operation:** Speaks directly to appliance communication modules (e.g. EK037, EK057).
- **Sub-second Response Times:** Instant state updates without third-party cloud polling delays.
- **Rich Device Profiles:** Over 30 appliance types with dedicated states, roles, and units.
- **Human-Readable & Raw Values:** Enriched plain-text statuses, program names, and phases.
- **Hardware-Safe Polling:** Strict sequential request queue per appliance to prevent XKM crashes.
- **Painless Credential Migration:** Encrypted export/import and manual entry for scratch installs.
- **Remote Control (Opt-in):** Start, stop, pause, power, and lighting controls via DOP2 opcodes.
- **Real-time Push (SuperVision, Opt-in):** Built-in local HTTP listener for instant state updates.

## Quick Start & Setup Guide

> [!IMPORTANT]
> This adapter is a personal testing environment for exploring local Miele@Home appliances and is currently **not** planned for the official ioBroker repositories (Latest / Stable). The author uses it in production — everyone is welcome to test it via npm (`iob url iobroker.miele-unbound`, or append a specific version like `@1.2.3`) and open [Issues](https://github.com/meistermopper/ioBroker.miele-unbound/issues) or [Pull Requests](https://github.com/meistermopper/ioBroker.miele-unbound/pulls). Direct installation from the GitHub URL is not supported because the TypeScript sources are only compiled for npm releases.

1. Install the adapter and create an instance.
2. In the **Login & Pairing** tab, select your country and follow the step-by-step login below.
3. Paste the captured `miele://...` address into the **miele:// Redirect URL** field and click **Fetch GroupKey**.
4. Save settings. The adapter discovers your appliances and creates their states.

If running in Docker with bridge networking, auto-discovery cannot receive multicast packets — enter appliance IP addresses manually on the **Appliances** tab. See [Network & Docker](#network-ports--docker).

### The Login, Step by Step

The final redirect address uses the `miele://` mobile app scheme. Desktop web browsers cannot handle this custom scheme, causing the browser to halt on a spinning wheel or a loading error. **This interruption is expected and indicates success.**

1. **Prepare Browser DevTools:**
   - Click **Open Login Page** (a new browser tab opens).
   - Press **F12** (or right-click and select *Inspect*) to open Developer Tools.
   - Switch to the **Network** tab.
   - Ensure network requests are retained:
     - **Chrome / Edge / Brave:** Check **Preserve log**.
     - **Firefox:** Click the gear icon ⚙️ and check **Persist Logs**.
2. **Sign In:**
   - Enter your standard Miele app account email and password.
   - Complete the sign-in. The browser will halt on a spinning circle or display a navigation error.
3. **Copy Redirect URL:**
   - In the DevTools **Network** tab, scroll to the last recorded request (often highlighted in red).
   - Look for an entry starting with `redirect?redirect_uri=miele...` or `miele://oauth2-code/...`.
   - Right-click the request ➔ **Copy** ➔ **Copy URL**.
   - Paste the copied address into the adapter's **miele:// Redirect URL** field and click **Fetch GroupKey**.

The household GroupID and GroupKey are stored in the instance configuration (with the GroupKey safely encrypted). This pairing process is only required once.

**US Accounts:** Select country `us` during login; Miele does not operate a separate US REST host, so the adapter retrieves the GroupKey from the **EU** region automatically. Local LAN operation works identically afterwards.

### Alternative: Encrypted Backup & Manual Credentials

In the **Credentials & Backup** tab, the adapter provides two flexible options for server migrations, fresh installs, or disaster recovery:

#### What does "Encrypted Backup" do?
The local `GroupKey` is the master cryptographic key granting local LAN access to all Miele appliances in your household. With the encrypted backup feature, you can safely export your credentials and migrate them to another system **without ever needing to repeat the Miele cloud login or DevTools token capture**:
* **What is included in the backup?**
  * The household **GroupID** and the secret **GroupKey**.
  * All manually configured appliances and IP addresses (**Appliances table**).
  * Creation timestamp.
* **How is it encrypted?**
  * Strong industry-standard **AES-256-GCM** (authenticated encryption with built-in tampering protection).
  * Key derivation from your chosen **Passphrase** via **PBKDF2** with 100,000 rounds (SHA-256) and a cryptographically random 16-byte salt.
  * This guarantees that your sensitive local LAN key is never exported or stored in plain text and can safely be stored in external notes or backups.
* **Exporting:** Ensure the instance is running ➔ enter a strong passphrase ➔ click **Export Backup** ➔ copy and store the generated backup string safely.
* **Restoring:** On a new or reinstalled instance, ensure the adapter instance is running (green status) ➔ paste the backup string and enter your passphrase ➔ click **Import / Restore** ➔ your credentials and manual appliance IPs are immediately restored.

#### Manual Entry
Alternatively, if you already have your household GroupID and 64-character hexadecimal GroupKey saved from a previous installation, you can paste them directly into the respective fields.

## Network: Ports & Docker

| Direction | Port | Purpose | Required |
|---|---|---|---|
| In/Out | UDP 5353 (mDNS) | Automatic LAN device discovery | For auto-discovery |
| Outbound | TCP 80 ➔ appliances | Local DOP2/H256 polling and controls | Yes |
| Outbound | TCP 443 ➔ miele-iot.com | Fetch initial GroupKey pairing token | One-time login only |

**Docker & Bridge Networking:**
Containers with bridge networking do not forward multicast UDP traffic. In this configuration, automatic mDNS discovery will not find appliances. You can either:
1. Run the container with `network_mode: host` to enable multicast auto-discovery.
2. Or enter the IP addresses of your Miele appliances manually in the **Appliances** tab.

<a id="time-server"></a>
## Appliance Time Server & Clock Synchronization (Optional)

Miele appliances synchronize their clock using a custom HTTP request (`GET http://ntp.mcs2.miele.com/V2/NTP/` on **TCP port 80**) rather than standard NTP. Appliances without internet connectivity drift over time and fail to switch Daylight Saving Time automatically. The adapter can answer these requests locally:

1. **Enable Time Server:** On the **Settings** tab, enable **Miele Time Server** and choose a port (default: `8780`).
2. **Redirect Traffic (DNS + Port 80):** Because the target URL and port `80` are hardcoded in appliance firmware, a DNS record alone (e.g. in Pi-hole or AdGuard Home) only redirects the IP address — you must also forward **TCP port 80** on the ioBroker host to **port 8780** (via `iptables`, Docker `-p 80:8780`, Reverse Proxy, or Router DNAT).

➡️ **[Detailed Step-by-Step Time Server Setup Guide (Pi-hole, AdGuard, iptables, Docker, nginx)](time-server.md)**

**Appliance Clock Synchronization (`keepDeviceClock`):**
Some appliances (e.g. ovens) maintain local wall clock time in `Settings/TimeSync`. Enabling **Keep appliance clock on local time** checks appliances hourly and corrects deviations larger than 2 minutes via a signed PUT request.

## Privacy & Local Operation

The adapter operates **strictly local-first**. The one-time Miele account login only serves to retrieve the household encryption key (`GroupKey`). During normal day-to-day operation:
- The adapter does not communicate with any cloud service.
- No user passwords or access tokens are stored or sent anywhere.
- Device state changes, energy metrics, and telemetry remain entirely inside your local network.

## Object Hierarchy

Each appliance is represented by its serial number as the device object:

- **`<serial>.info`**: Reachability, technical model name, material number, firmware version, IP, and `localControl` (`yes`/`no`/`unknown` derived from WiFi module type).
- **`<serial>.state`**: Operating status, program ID and name, phase, remaining time (with automatic clock fallback `remainingEstimated`), door, errors.
- **`<serial>.sensors`**: Temperature zones, spin speeds, drying steps, battery, ventilation.
- **`<serial>.eco`**: Targeted EcoFeedback energy (kWh/Wh), water consumption, and heating metrics.
- **`<serial>.control`**: Remote actions (start, stop, pause, power, lighting, and program selection via `control.programId`) when enabled.

## Legal Disclaimer

This is an **unofficial, community-developed** project and is **not affiliated with or endorsed by [Miele & Cie. KG](https://www.miele.com/)**. "Miele", "Miele@home", and related trademarks belong to Miele & Cie. KG and are used solely for identification and compatibility purposes.

The adapter utilizes local communication protocols reverse-engineered by the open-source community. Usage is at your own risk. The software is distributed under the MIT license without warranty of any kind.

## Changelog
### **WORK IN PROGRESS**
- Support country-specific OAuth endpoints (PL/IT) and RemoteStatus.IsActivated fallback
- Support DOP1 hood lighting/fan control and KMDA7876/7634 hob extractor level readout
- Keep hoods/fridges on idle polling, hide running drum door warning, refine mDNS filter
- Update node-forge override (^1.5.0) to resolve Dependabot security alerts

### 1.11.2 (2026-12-27)
- Fall back to local /24 subnet scan when mDNS auto-discovery finds no appliances

### 1.11.1 (2026-12-27)
- Ignore non-appliance mDNS services (push listeners, time servers) during auto-discovery

### 1.11.0 (2026-12-27)
- Query both Miele servers (EU/AS) during login, match LAN appliances, and explain 403/404
- Refine washer program 123 label to Dark garments / Denim (dark_jeans)
- Clarify project status and npm installation notice in README files
- Add domutils override (^4.1.0) to resolve Dependabot security alerts

### 1.10.2 (2026-12-19)
- Block all remote control.* commands for hobs (14/27/28/74) and fix device capability sets
- Set nogit flag in io-package.json and note non-GitHub install in README
- Update @iobroker/dev-server to 0.9.2 and remove obsolete patch-ps-tree workaround
- Temporarily disable macos-latest CI runner (linux/win32)

### 1.10.1 (2026-12-06)
- Add phases 525 (hygiene drying), 11052 (paused), 11053 (cancelled) in all 11 languages
- Log unknown programme phases once per appliance and redact full serial numbers in logs
- Harden polling, state processing, API timeouts, and shutdown lifecycle
- Extract admin message, time server, command, and device context handlers from main module
- Prevent duplicate older-changelog links during release rotation in manage-changelogs.js

Older changelog entries can be found in [CHANGELOG_OLD.md](../../CHANGELOG_OLD.md).

## License

MIT License

Copyright (c) 2026 meistermopper <meister.mopper@gmail.com>

See [LICENSE](../../LICENSE) for more details.
