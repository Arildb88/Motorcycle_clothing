#!/usr/bin/env python3
"""Create local Docker configuration once; never replace existing credentials."""
import os
from pathlib import Path
import secrets

root = Path(__file__).resolve().parent.parent
target = root / ".env.docker"
template = (root / ".env.docker.example").read_text()
for name in ("POSTGRES_PASSWORD", "JWT_SECRET", "TOKEN_ENCRYPTION_KEY"):
    template = template.replace(name + "=\n", name + "=" + secrets.token_hex(32) + "\n")
try:
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
except FileExistsError:
    print(".env.docker already exists; existing credentials were preserved.")
else:
    with os.fdopen(fd, "w") as config:
        config.write(template)
    print("Created .env.docker with separate random secrets.")
    print("ORS_API_KEY is empty: login, profile and wardrobe can be tested.")
    print("Add a real ORS key later to enable place search and road routing.")
