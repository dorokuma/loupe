.PHONY: check test check-mod gate

# 唯一检查入口：verifier 与 CI 只调用这个目标。
check: test gate check-mod

test:
	NODE_OPTIONS=--experimental-vm-modules node --test tests/*.test.mjs

gate:
	bash scripts/release-check.sh --ci

check-mod:
	PATH="$$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$$PATH" herdr-app check mods/loupe