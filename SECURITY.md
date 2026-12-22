# Security

Please report a vulnerability privately through GitHub: open the "Security" tab of this repository and choose "Report a vulnerability". Do not open a public issue.

Of particular interest are ways to make twicefold contact a host that was not allowed, and secrets that appear in its output.

Only the latest version gets fixes.

twicefold treats responses as untrusted: they are limited to 1 MiB and control characters are escaped. It treats the config file as yours. A config can choose which environment variables are sent, but only to loopback or to a host you name on the command line, so do not run a config that you have not read with `--allow-host`.
