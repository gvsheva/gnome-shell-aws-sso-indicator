# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Build artifacts for the extension: compiled GSettings schema and .mo files.
# The extension directory is expected to be (a symlink to) this checkout,
# so `make` is enough for the shell to pick up schema/translation changes.
DOMAIN   := aws-sso-indicator
SCHEMA   := org.gnome.shell.extensions.$(DOMAIN)
PO       := $(wildcard po/*.po)
MO       := $(patsubst po/%.po,locale/%/LC_MESSAGES/$(DOMAIN).mo,$(PO))
SOURCES  := extension.js prefs.js
BUGS_URL := https://github.com/gvsheva/gnome-shell-aws-sso-indicator/issues
OUTDIR   ?= .

all: schemas/gschemas.compiled $(MO)

schemas/gschemas.compiled: schemas/*.gschema.xml
	glib-compile-schemas --strict schemas/

locale/%/LC_MESSAGES/$(DOMAIN).mo: po/%.po
	@mkdir -p $(dir $@)
	msgfmt --check -o $@ $<

# Regenerate the template and merge it into the existing .po files. The
# template is only replaced when something other than the creation date
# changed, so `make pot` does not produce noise in git.
pot: $(SOURCES)
	xgettext --from-code=UTF-8 --language=JavaScript --keyword=_ --keyword=ngettext:1,2 \
	    --package-name=$(DOMAIN) --msgid-bugs-address=$(BUGS_URL) -o po/$(DOMAIN).pot.new $(SOURCES)
	@if diff -q -I '^"POT-Creation-Date' po/$(DOMAIN).pot po/$(DOMAIN).pot.new >/dev/null 2>&1; then \
	    rm po/$(DOMAIN).pot.new; else mv po/$(DOMAIN).pot.new po/$(DOMAIN).pot; fi
	for po in $(PO); do msgmerge --quiet --update --backup=none $$po po/$(DOMAIN).pot; done

# The zip compiles the schema and the translations itself; extension.js,
# prefs.js, metadata.json and stylesheet.css are included by default.
pack:
	gnome-extensions pack . --force --extra-source=lib \
	    --schema=schemas/$(SCHEMA).gschema.xml --podir=po --out-dir=$(OUTDIR)

lint:
	npm run --silent lint

test-unit:
	gjs -m tests/test-lib.js

test-prefs: schemas/gschemas.compiled
	tests/run-prefs.sh

test: test-unit test-prefs
	tests/run.sh

clean:
	rm -rf locale schemas/gschemas.compiled *.shell-extension.zip po/$(DOMAIN).pot.new

.PHONY: all pot pack lint test test-unit test-prefs clean
