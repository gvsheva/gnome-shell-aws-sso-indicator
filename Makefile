# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Build artifacts for the extension: compiled GSettings schema and .mo files.
# The extension directory is expected to be (a symlink to) this checkout,
# so `make` is enough for the shell to pick up schema/translation changes.
DOMAIN   := aws-sso-indicator
PO       := $(wildcard po/*.po)
MO       := $(patsubst po/%.po,locale/%/LC_MESSAGES/$(DOMAIN).mo,$(PO))
SOURCES  := extension.js prefs.js

all: schemas/gschemas.compiled $(MO)

schemas/gschemas.compiled: schemas/*.gschema.xml
	glib-compile-schemas --strict schemas/

locale/%/LC_MESSAGES/$(DOMAIN).mo: po/%.po
	@mkdir -p $(dir $@)
	msgfmt --check -o $@ $<

# Regenerate the template and merge it into the existing .po files.
pot: $(SOURCES)
	xgettext --from-code=UTF-8 --language=JavaScript --keyword=_ \
	    --package-name=$(DOMAIN) --msgid-bugs-address= -o po/$(DOMAIN).pot $(SOURCES)
	for po in $(PO); do msgmerge --quiet --update --backup=none $$po po/$(DOMAIN).pot; done

pack: all
	gnome-extensions pack . --force --extra-source=lib --extra-source=prefs.js \
	    --schema=schemas/org.gnome.shell.extensions.$(DOMAIN).gschema.xml --podir=po

test:
	tests/run.sh

clean:
	rm -rf locale schemas/gschemas.compiled *.shell-extension.zip

.PHONY: all pot pack test clean
