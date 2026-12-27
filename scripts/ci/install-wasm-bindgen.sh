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
mode=${JVC_TOOL_CACHE_MODE:-normal}
use_cache=0
save=false

# A hit needs an executable, a zero exit, and the exact version string.
read_version() {
  local bin=$1 actual status
  if [[ ! -x $bin ]]; then
    printf '<missing>'
    return 1
  fi
  actual=$("$bin" --version 2>/dev/null) && status=0 || status=$?
  if [[ $status -ne 0 || -z $actual ]]; then
    printf '<empty>'
    return 1
  fi
  printf '%s' "$actual"
}

if [[ $mode == bypass ]]; then
  echo "binding-tool-cache: bypass"
elif [[ $outcome == success && $hit == true ]]; then
  if actual=$(read_version "$tool_dir/bin/wasm-bindgen") && [[ $actual == "$expected" ]]; then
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
  if ! actual=$(read_version "$tool_dir/bin/wasm-bindgen") || [[ $actual != "$expected" ]]; then
    echo "Installed wasm-bindgen reported '${actual:-<empty>}'." >&2
    exit 1
  fi
  echo "binding-tool-source: install"
  if [[ $mode != bypass && $outcome == success && $hit != true ]]; then
    save=true
  fi
fi

echo "binding-tool-version: $actual"

if [[ -n ${GITHUB_PATH:-} && -n ${GITHUB_OUTPUT:-} ]]; then
  echo "$tool_dir/bin" >> "$GITHUB_PATH"
  echo "save=$save" >> "$GITHUB_OUTPUT"
fi
