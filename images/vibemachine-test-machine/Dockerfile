# Test machine (task VM-534, SPEC §17.43): a throwaway "machine" for runs — systemd as PID 1 and its own dockerd.
# The node agent builds it natively on first use (classic builder, memory capped) as vibem-test-machine:<hash> and
# starts it privileged with a private cgroup namespace; it is never pushed. packages/node/src/test-machines.ts embeds
# this file verbatim (a unit test keeps both equal): change both together.
FROM debian:bookworm-slim
ENV container=docker DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd systemd-sysv dbus docker.io ca-certificates curl iproute2 \
    procps less \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 && systemctl enable docker.service containerd.service \
 && systemctl mask getty.target console-getty.service systemd-firstboot.service systemd-udevd.service \
    systemd-udevd-control.socket systemd-udevd-kernel.socket systemd-logind.service sys-kernel-debug.mount \
    sys-kernel-tracing.mount dev-hugepages.mount systemd-remount-fs.service \
 && rm -f /etc/machine-id /var/lib/dbus/machine-id && touch /etc/machine-id
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
