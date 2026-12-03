NAME := lifescrobbler
ADDON_ID := {b68baee5-0684-4b5a-a606-7f7aa25f6809}
VERSION := $(shell sed -n 's/^  "version": "\([^"]*\)",/\1/p' manifest.json)
DIST := dist
ARTIFACT := $(DIST)/$(NAME)-$(VERSION).xpi
RAW_URL := https://raw.githubusercontent.com/powellc/lifescrobbler/main/$(DIST)/$(NAME)-$(VERSION).xpi

.PHONY: release sign updates

release:
	npx --yes web-ext@10 build --overwrite-dest --ignore-files Makefile updates.json $(DIST)

sign: release
	npx --yes web-ext@10 sign --channel unlisted \
		--api-key "$$AMO_JWT_ISSUER" --api-secret "$$AMO_JWT_SECRET"

updates:
	@xpi=$$(ls web-ext-artifacts/*-$(VERSION).xpi 2>/dev/null | head -1); \
	test -n "$$xpi" || { echo "no signed XPI for $(VERSION); run make sign" >&2; exit 1; }; \
	mkdir -p $(DIST); \
	cp "$$xpi" $(ARTIFACT); \
	python3 -c 'import hashlib, json, sys; \
h = hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest(); \
manifest = {"addons": {sys.argv[2]: {"updates": [{"version": sys.argv[3], "update_link": sys.argv[4], "update_hash": "sha256:" + h}]}}}; \
open("updates.json", "w").write(json.dumps(manifest, indent=2) + "\n")' \
		$(ARTIFACT) '$(ADDON_ID)' '$(VERSION)' '$(RAW_URL)'
	@echo "wrote updates.json; commit and push both files:"
	@echo "  $(ARTIFACT)"
	@echo "  updates.json"
