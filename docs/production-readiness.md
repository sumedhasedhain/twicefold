# Production readiness

Version 0.1.0 is a first release. It is suitable for local use and for CI against a test system. Its author has only run it against the servers in this repository, not against a real third-party API.

| Area         | State                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| Detection    | Eleven planted bugs, each caught by exactly the expected scenarios                                                   |
| False alarms | 100 consecutive runs of all scenarios against the correct server pass (with a shortened quiet period in calibration) |
| Overlap      | Shown by a barrier inside the demo server                                                                            |
| Leaks        | After the 100 runs no socket, timer or handle is left                                                                |
| Target check | Tested with redirects, changing DNS answers, mixed addresses, unusual IP notations and proxy variables               |
| Secrets      | Tested in all three formats with a server that echoes them. An encoded copy (Base64, URL) would not be recognised    |
| Platforms    | Developed on Windows 11 with Node 24. CI is set up for Ubuntu and Windows; macOS is not tested                       |
| HTTPS        | Tested with a private certificate, trusted and not trusted                                                           |

Not suitable for:

- production systems, since it leaves real operations behind and does not clean up
- systems with other traffic, unless the probe can be limited to data that only this run touches
- proof that no race exists: see the limits in the README

The config format and the JSON report may still change before 1.0.
