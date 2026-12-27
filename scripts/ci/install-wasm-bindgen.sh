#!/usr/bin/env bash
# Install the pinned binding tool when the cache is not an exact hit.
# The action passes the directory, the tool version, and the Rust version.
set -euo pipefail

tool_dir=${JVC_BINDGEN_DIR:?}
version=${JVC_BINDGEN_VERSION:?}
rust=${JVC_BINDGEN_RUST:?}
expected="wasm-bindgen ${version}"
outcome=${JVC_TOOL_CACHE_OUTCOME:-failure}
hit=${JVC_TOOL_CACHE_HIT:-}
use_cache=0
save=false

if [[ $outcome == success && $hit == true ]]; then
  if [[ -x $tool_dir/bin/wasm-bindgen ]]; then
    actual=$("$tool_dir/bin/wasm-bindgen" --version 2>/dev/null || true)
  else
    actual='<missing>'
  fi
  if [[ $actual == "$expected" ]]; then
    use_cache=1
    echo "binding-tool-cache: hit"
    echo "binding-tool-source: cache"
  else
    echo "binding-tool-cache: wrong-version"
    echo "binding-tool-reported: ${actual:-<empty>}"
  fi
elif [[ $outcome == success ]]; then
  echo "binding-tool-cache: miss"
else
  echo "binding-tool-cache: failed"
  echo "binding-tool-cache-outcome: $outcome"
fi

if [[ $use_cache -eq 0 ]]; then
  rustc_version=$(rustc --version)
  if [[ $rustc_version != rustc\ ${rust}\ * ]]; then
    echo "cargo would use '$rustc_version', not Rust ${rust}." >&2
    exit 1
  fi
  # A restored directory can be empty or the wrong version. Install into a new one.
  rm -rf "$tool_dir"
  mkdir -p "$tool_dir"
  cargo install wasm-bindgen-cli --version "$version" --locked --jobs 2 --root "$tool_dir"
  actual=$("$tool_dir/bin/wasm-bindgen" --version)
  if [[ $actual != "$expected" ]]; then
    echo "Installed wasm-bindgen reported '$actual'." >&2
    exit 1
  fi
  echo "binding-tool-source: install"
  if [[ $outcome == success && $hit != true ]]; then
    save=true
  fi
fi

if [[ -n ${GITHUB_PATH:-} ]]; then
  echo "$tool_dir/bin" >> "$GITHUB_PATH"
fi
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  echo "save=$save" >> "$GITHUB_OUTPUT"
fi
