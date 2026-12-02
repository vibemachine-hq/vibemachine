UPDATE `nodes` SET `arch` = 'amd64' WHERE lower(`arch`) IN ('x64', 'x86_64');--> statement-breakpoint
UPDATE `nodes` SET `arch` = 'arm64' WHERE lower(`arch`) IN ('aarch64', 'arm64v8');--> statement-breakpoint
UPDATE `probes` SET `arch` = 'amd64' WHERE lower(`arch`) IN ('x64', 'x86_64');--> statement-breakpoint
UPDATE `probes` SET `arch` = 'arm64' WHERE lower(`arch`) IN ('aarch64', 'arm64v8');
