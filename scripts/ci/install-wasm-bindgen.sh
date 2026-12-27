#!/usr/bin/env bash
# Install wasm-bindgen 0.2.105 when the cache is not an exact hit of that version.
# The workflow sets JVC_TOOL_CACHE_OUTCOME and JVC_TOOL_CACHE_HIT from the cache step.
set -euo pipefail

if [[ -n ${GITHUB_WORKSPACE:-} ]]; then
  cd "$GITHUB_WORKSPACE"
fi

tool_dir=${JVC_BINDGEN_DIR:-/build/jbovlacku/wasm-bindgen-0.2.105}
expected='wasm-bindgen 0.2.105'
outcome=${JVC_TOOL_CACHE_OUTCOME:-failure}
hit=${JVC_TOOL_CACHE_HIT:-}

use_cache=0
if [[ $outcome == success && $hit == true ]]; then
  if [[ -x $tool_dir/bin/wasm-bindgen ]]; then
    actual=$("$tool_dir/bin/wasm-bindgen" --version 2>/dev/null || true)
    if [[ $actual == "$expected" ]]; then
      use_cache=1
      echo "binding-tool-cache: hit"
    else
      echo "binding-tool-cache: wrong-version"
      echo "binding-tool-reported: ${actual:-<empty>}"
    fi
  else
    echo "binding-tool-cache: wrong-version"
    echo "binding-tool-reported: <missing>"
  fi
elif [[ $outcome == success ]]; then
  echo "binding-tool-cache: miss"
else
  echo "binding-tool-cache: failed"
  echo "binding-tool-cache-outcome: $outcome"
fi

save=false
if [[ $use_cache -eq 0 ]]; then
  rustc_version=$(rustc --version)
  if [[ $rustc_version != rustc\ 1.99.0\ * ]]; then
    echo "cargo would use '$rustc_version', not Rust 1.99.0." >&2
    exit 1
  fi
  # A restored directory can be empty or the wrong version. Install into a new one.
  rm -rf "$tool_dir"
  mkdir -p "$tool_dir"
  cargo install wasm-bindgen-cli --version 0.2.105 --locked --jobs 2 --root "$tool_dir"
  actual=$("$tool_dir/bin/wasm-bindgen" --version)
  if [[ $actual != "$expected" ]]; then
    echo "Installed wasm-bindgen reported '$actual'." >&2
    exit 1
  fi
  echo "binding-tool-source: install"
  if [[ $outcome == success && $hit != true ]]; then
    save=true
  fi
else
  echo "binding-tool-source: cache"
fi

if [[ -n ${GITHUB_PATH:-} ]]; then
  echo "$tool_dir/bin" >> "$GITHUB_PATH"
fi
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  echo "save=$save" >> "$GITHUB_OUTPUT"
  echo "tool_dir=$tool_dir" >> "$GITHUB_OUTPUT"
fi
