FROM postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a AS prepared
# Drop build-time package logs and the auxiliary loader cache in the install layer.
RUN apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --only-upgrade --no-install-recommends --no-remove \
        libc6=2.41-12+deb13u6 libc-bin=2.41-12+deb13u6 \
        libc-l10n=2.41-12+deb13u6 locales=2.41-12+deb13u6 \
        libssl3t64=3.5.10-1~deb13u1 openssl=3.5.10-1~deb13u1 \
        openssl-provider-legacy=3.5.10-1~deb13u1 \
        libzstd1=1.5.7+dfsg-1+deb13u1 zstd=1.5.7+dfsg-1+deb13u1 \
        login.defs=1:4.17.4-2+deb13u1 passwd=1:4.17.4-2+deb13u1 \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /var/log/apt/history.log /var/log/apt/term.log /var/log/dpkg.log /var/cache/ldconfig/aux-cache

COPY --chmod=0644 notices/postgres-packaging/LICENSE notices/postgres-packaging/AUTHORS /usr/share/doc/docker-library-postgres/

# Verify the inherited helper and the two exact handoff scripts before changing them.
RUN set -eu; \
    chmod 0755 /usr/share/doc/docker-library-postgres; \
    test "$(dpkg-query -W -f='${Version}' util-linux)" = 2.41.5-0+deb13u1; \
    dpkg-query -L util-linux | grep -Fxq /usr/bin/setpriv; \
    test -f /usr/bin/setpriv; test ! -L /usr/bin/setpriv; test -x /usr/bin/setpriv; \
    test "$(stat -c '%a %u:%g' /usr/bin/setpriv)" = '755 0:0'; \
    test "$(id -u postgres):$(id -g postgres):$(id -G postgres)" = '999:999:999 101'; \
    test "$(getent passwd postgres | cut -d: -f6)" = /var/lib/postgresql; \
    test "$(getent group ssl-cert | cut -d: -f3)" = 101; \
    test "$(readlink /usr/local/bin/docker-enforce-initdb.sh)" = docker-ensure-initdb.sh; \
    printf '%s\n' \
        '48647812e68165e2943abe82a1a7cb8364d6e9f8b6b6aefc179868b66a327c46  /usr/local/bin/docker-entrypoint.sh' \
        '922ade6b23a312e65023349b36e873752b15ff38ae4c0ae461d74451e104f312  /usr/local/bin/docker-ensure-initdb.sh' \
        | sha256sum -c -; \
    sed -i 's|exec gosu postgres "$BASH_SOURCE" "$@"|HOME=/var/lib/postgresql exec /usr/bin/setpriv --reuid=postgres --regid=postgres --groups=ssl-cert -- "$BASH_SOURCE" "$@"|' \
        /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-ensure-initdb.sh; \
    printf '%s\n' \
        '9fe98442977184eb0af16d5cd70eb90d9ca897ce67226e2a8971bb0f127e0cf3  /usr/local/bin/docker-entrypoint.sh' \
        '26bd9aa6fc3af5edf2e884e725bf2990d693d724a37ec5dbb3bc39794c90d263  /usr/local/bin/docker-ensure-initdb.sh' \
        '87ffd2c45e3f90cfa3407b5c40ef8333e87c3e875e4895f8b64df758198deafc  /usr/share/doc/docker-library-postgres/LICENSE' \
        'a016549e5373f5fd36b698ac4d73a894e7818b50a0c0837f18788cccd6a6da1a  /usr/share/doc/docker-library-postgres/AUTHORS' \
        | sha256sum -c -; \
    rm /usr/local/bin/gosu

# Ship only the resulting filesystem so the retired executable cannot persist in a lower layer.
FROM scratch
COPY --from=prepared / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/16/bin
ENV LANG=en_US.utf8
ENV PG_MAJOR=16
ENV PG_VERSION=16.16-1.pgdg13+1
ENV PGDATA=/var/lib/postgresql/data
EXPOSE 5432/tcp
VOLUME ["/var/lib/postgresql/data"]
STOPSIGNAL SIGINT
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres"]
