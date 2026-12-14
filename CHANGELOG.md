# Changelog

All notable changes for users of Holodeck Portal. Versions follow [semantic versioning](https://semver.org/).

## 1.0.4

- Security: transferring or removing a lab now also ends webtop desktops that were already open through the
  portal's webtop gateway. Previously only new connections were refused, so a former owner's open desktop could keep
  working. If the portal can't confirm the connections are closed, a transfer shows a warning and a removal notifies
  administrators.
- Security: dependency updates (glob, minimatch, brace-expansion) for published advisories.
- Hardening: staged update folders accept only a plain x.y.z version, and certificate bundles are split without a
  regular expression that could be made slow by crafted input.
- Fix: error messages from PowerCLI and PowerShell (for example a failed vCenter sign-in) no longer show raw colour
  codes in job, lab and router errors and in notifications.
- Webtop gateway relays always run as processes of the portal; the systemd relay mode, whose unit was never shipped,
  is removed.

## 1.0.3

1.0.2 was not released; its changes are part of this version.


- Fix: redeploying a lab on a Holorouter that had deployed the same configuration before failed at once (empty
  datastore and port group). Every new deployment now reruns Holodeck's prechecks, so placement always follows the
  router's current capacity profile, and other jobs keep the placement the prechecks chose on that router.
- Fix: a deployment could inherit options from an earlier lab of the same configuration (for example a VCF
  management domain deployed as provision-only), because Holodeck keeps its deployment flags (VVF, management only,
  provision only, edge clusters, VCF Automation, Supervisor) and the VCF Installer's depot settings (offline depot,
  proxy) in the configuration file and never clears them. An online deployment could therefore use an earlier lab's
  offline depot. Every new deployment now starts them from Holodeck's defaults; other jobs see the settings of the lab
  their router deployed.
- Fix: a deployment from a depot the configuration isn't set up for (online without a Broadcom download token, or
  offline without the depot's address) now stops before it starts, with a message that names the configuration and
  where to fix it. The deploy form greys out depot types that aren't set up and defaults to one that is. VCF 9.1
  Provision-only deployments need no depot details (they stop before the depot is used).
- VCF 9.1 online depots: the deployment asks for the VCF Installer's activation code when it reaches the depot setup,
  also when no token is stored for the configuration.

## 1.0.1

Source-only release: no change to the portal, and no new downloads (use 1.0.0's).

- Tests: the network-slot tests no longer depend on the network of the machine they run on (they failed on build
  machines whose own subnet overlaps the test lab pool).

## 1.0.0

First public release, under the Apache License 2.0.

- Self-service labs on Holodeck 9.x: deploy VCF and VVF labs with every `New-HoloDeckInstance` option, answer
  Holodeck's questions in the browser, power, suspend, day-2 operations, diagnostics and removal.
- A fleet of Holorouters, one lab each: deploy them from the Holorouter OVA or import existing ones, capacity
  profiles per configuration, installation files copied between routers.
- Lab access through each router's webtop, opened through the portal over HTTPS by default.
- Network pool with blocked VLANs and networks, slot-based lab names, quotas, leases in days, optional suspend and
  shut down of idle labs.
- Sign-in with local accounts, OpenID Connect or SAML 2.0.
- Photon OS appliance (OVA) with signed one-click updates and automatic rollback; container image for Docker hosts
  with a release verifier.
- Certificate management (CSR, install, upload, roll back) and an audit log.
