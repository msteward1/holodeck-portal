# Changelog

All notable changes for users of Holodeck Portal. Versions follow [semantic versioning](https://semver.org/).

## 1.0.5

Holodeck 9.1.1 support. Routers running Holodeck 9.1.0 and 9.1.1 can be used side by side.

- Holodeck 9.1.1: each configuration records the Holodeck release it was created with (existing configurations get
  the release most of your routers run), and only routers running that release deploy it. New configuration lets you
  choose the release, and the configuration cards show it. A router can only take a capacity profile of its own
  release; the router page shows each profile's release and says why a mismatched one can't be used.
- Holodeck 9.1.1: the VCF versions offered come from the routers' own Holodeck (its bill of materials), so 9.1.1.0 is
  offered by 9.1.1 routers, and the deploy form defaults to the newest version available.
- Holodeck 9.1.1: capacity profiles have an optional Lab VM folder (an existing vCenter folder) for a lab's nested
  hosts and appliances; blank keeps the datacenter's root folder.
- Holodeck 9.1.1 on standalone ESXi hosts: deployments no longer fail at Holodeck's cluster lookup (the job log shows
  one harmless "Cluster ... was not found" message).
- New: Reset Holodeck on a router without a lab runs Holodeck's Reset-HoloRouter (and clears its deployment state),
  then reboots the router, waits for it and checks it. It needs a typed confirmation and isn't available on the
  portal's own host or on a router Holodeck hasn't configured yet (no lab so far).
- New: the admin Configurations page hides disabled configurations behind a "Show disabled" switch; an amber "!"
  marks hidden ones that still have active labs.
- New: a lab that failed while Holodeck was building its nested ESX hosts shows a warning before Retry deployment,
  because Holodeck can't resume that step (it builds a new set of hosts and leaves the partial ones behind); removing
  and redeploying is suggested instead.
- Fix: deploying a Holorouter to a standalone ESXi host failed with "Invalid URI". The portal now uploads the OVA to
  the host itself, over HTTPS that only accepts the host's approved certificate.
- Fix: deploying a Holorouter into vCenter with strict certificate checking failed for a configuration that had never
  run a precheck.
- Deploy new only offers capacity profiles whose configuration matches the Holodeck release of the OVA in Settings,
  and the job checks the downloaded OVA's release again before deploying.
- Fix: resuming (Retry deployment) a lab could use the wrong VCF version or lose the nested hosts' certificate
  thumbprints Holodeck had recorded, so the VCF Installer rejected the management domain.
- Fix: configuration prechecks on a new configuration failed with an empty datastore; they now use the capacity
  profile of the router they run on, like labs.
- Fix: changing a configuration's target host credentials failed, and unregistering a configuration failed once any
  job had run for it. Unregistering a configuration that past labs refer to now says it disables it instead.

Holodeck 9.1.1 changed its check of distributed (VDS) trunk port groups: 9.1.0 requires promiscuous mode Accept,
9.1.1 requires promiscuous mode Reject with MAC learning enabled (forged transmits Accept in both). One distributed port
group can't serve both releases, so give the capacity profiles of each release their own trunk port groups. Standard
vSwitch port groups are unchanged.

Known issues (Holodeck 9.1, reported upstream):

- VVF 9.1 labs: Holodeck sizes the nested hosts at 32 GB, which is too little for VCF 9.1.1 (VCF Operations
  telemetry can stall). A later version will let you choose a larger host size when deploying.
- VVF 9.1 labs: Holodeck's step that disables the vSAN HCL warning reports an error; the deployment continues.

Not yet tested: the Online depot token prompt of a full Holodeck 9.1.1 deployment. Feedback welcome.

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
