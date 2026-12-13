#!/bin/sh
set -eu
# Match the X2D's trust chain. MQTT and FTPS send a device intermediate,
# whereas the built-in RTSPS endpoint sends just the printer leaf.
cd "$1"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=TestRoot \
    -addext basicConstraints=critical,CA:TRUE -keyout root.key -out cert.pem 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj /CN=TestDeviceCA -keyout issuer.key -out issuer.csr 2>/dev/null
printf '%s\n' 'basicConstraints=critical,CA:TRUE,pathlen:0' 'keyUsage=critical,keyCertSign,cRLSign' > issuer.ext
openssl x509 -req -in issuer.csr -CA cert.pem -CAkey root.key -set_serial 2 -days 1 \
    -extfile issuer.ext -out issuer.pem 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj /CN=FIXTURE -keyout key.pem -out leaf.csr 2>/dev/null
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'subjectAltName=DNS:FIXTURE' 'extendedKeyUsage=serverAuth' > leaf.ext
openssl x509 -req -in leaf.csr -CA issuer.pem -CAkey issuer.key -set_serial 3 -days 1 \
    -extfile leaf.ext -out leaf.pem 2>/dev/null
rm root.key issuer.key issuer.csr issuer.ext leaf.csr leaf.ext
chmod 755 .
chmod 644 ./*.pem
