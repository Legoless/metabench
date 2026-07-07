FROM swift:6.1-jammy

COPY workspace/Package.swift workspace/Package.resolved /opt/dep-warm/
RUN cd /opt/dep-warm && swift package resolve && rm -rf /opt/dep-warm
