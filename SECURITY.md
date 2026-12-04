# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 1.0.6   | ✅        |
| < 1.0.6 | ❌        |

## Transport Security

ojowaPTM transports audio over **unencrypted `ws://`** on your local WiFi network. There is no TLS and no authentication on the plugin's audio listener.

**Only use on trusted local networks.** Any device that can reach the plugin listener may attempt to send audio to OBS. Use firewall rules to restrict access and do not expose the plugin port to untrusted networks.

## Reporting a Vulnerability

If you discover a security issue, please report it privately. Do not open a public GitHub issue for security vulnerabilities.

Contact: security@ojowa.com (or open a private advisory through your platform's security advisories feature).

We will:
1. Acknowledge your report within 5 business days
2. Investigate and confirm the issue
3. Coordinate a fix and release timeline with you
4. Credit you in the release notes (unless you prefer to remain anonymous)

## Disclosure

We follow coordinated disclosure. Please give us reasonable time to remediate before public disclosure.
