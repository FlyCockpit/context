#!/usr/bin/env bash
# Called by the serialized, real Release workflow.
set -euo pipefail
shopt -s inherit_errexit

repo="repos/$GITHUB_REPOSITORY"
image=ghcr.io/flycockpit/context
asset_name=container-image.txt

fail() {
  printf '::error::%s\n' "$*" >&2
  exit 1
}

releases() {
  gh api --paginate --slurp "$repo/releases?per_page=100" | jq -ce 'add // []'
}

tag_commit() {
  # No match exits zero with empty output. Network failures remain failures.
  local ref="refs/tags/$RELEASE_TAG"
  git ls-remote origin "$ref" "$ref^{}" |
    awk '$2 ~ /\^\{\}$/ { peeled = $1 } { sha = $1 } END { print (peeled ? peeled : sha) }'
}

require_new_version() {
  local highest
  highest=$(jq -r '.[] | select(.draft == false and .prerelease == false)
    | .tag_name | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))' <<<"$1" |
    { cat; printf '%s\n' "$RELEASE_TAG"; } | sort -V | tail -n 1)
  [[ "$highest" == "$RELEASE_TAG" ]] ||
    fail "$highest is already published. Release a newer version instead of publishing $RELEASE_TAG."
}

asset_id() {
  jq -er --arg name "$asset_name" '
    .assets | select(length == 1) | .[0] | select(.name == $name and .state == "uploaded") | .id' <<<"$1" ||
    fail "Release $RELEASE_TAG must have one uploaded $asset_name asset. Earlier releases cannot be republished."
}

published_id() {
  jq -r --arg tag "$RELEASE_TAG" '.[] | select(.tag_name == $tag and .draft == false) | .id' <<<"$1"
}

valid_digest() {
  [[ "$1" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid container digest for $RELEASE_TAG."
}

require_published_commit() {
  jq -e --arg sha "$2" '($sha | test("^[0-9a-f]{40}$")) and
    .draft == false and .target_commitish == $sha' <<<"$1" >/dev/null ||
    fail "Release $RELEASE_TAG and its git tag do not identify the same commit."
}

check() {
  local all id commit release
  all=$(releases)
  id=$(published_id "$all")
  commit=$(tag_commit)
  if [[ -n "$id" ]]; then
    release=$(gh api "$repo/releases/$id")
    require_published_commit "$release" "$commit"
    asset_id "$release" >/dev/null
    echo "published=true" >> "$GITHUB_OUTPUT"
  else
    [[ -z "$commit" ]] || fail "Tag $RELEASE_TAG exists without a matching published release."
    require_new_version "$all"
  fi
}

registry_digest() {
  local ref=$1 result
  if result=$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>&1); then
    valid_digest "$result"
    printf '%s\n' "$result"
  elif [[ "$result" != "ERROR: $ref: not found" ]]; then
    fail "Could not resolve $ref: $result"
  fi
}

version_digest() {
  local existing
  existing=$(registry_digest "$image:$RELEASE_VERSION")
  [[ -z "$existing" || "$existing" == "$digest" ]] ||
    fail "$image:$RELEASE_VERSION already points to $existing. Release versions are immutable."
  printf '%s' "$existing"
}

promote() {
  local ref="$image:$1"
  docker buildx imagetools create --tag "$ref" "$image@$digest"
  [[ "$(registry_digest "$ref")" == "$digest" ]] || fail "$ref does not resolve to $digest."
}

verify_provenance() {
  local delay
  for delay in 0 5 10; do
    sleep "$delay"
    if gh attestation verify "oci://$image@$digest" --repo "$GITHUB_REPOSITORY" \
      --signer-workflow "$GITHUB_REPOSITORY/.github/workflows/release.yml" \
      --source-digest "$1" --deny-self-hosted-runners; then
      return
    fi
  done
  fail "Could not verify provenance for the staged image."
}

publish() {
  local all id drafts draft_id release commit stored asset delay existing latest latest_tag
  local source_sha=$GITHUB_SHA
  all=$(releases)
  id=$(published_id "$all")
  commit=$(tag_commit)
  if [[ -z "$id" ]]; then
    [[ -z "$commit" ]] || fail "Tag $RELEASE_TAG exists without a matching published release."
    require_new_version "$all"
    digest=$STAGED_DIGEST
    valid_digest "$digest"
    version_digest >/dev/null
    verify_provenance "$source_sha"

    # Replace hidden drafts left by incomplete uploads. No published release is edited.
    drafts=$(jq -r --arg tag "$RELEASE_TAG" '.[] | select(.tag_name == $tag and .draft) | .id' <<<"$all")
    for draft_id in $drafts; do
      gh api --method DELETE "$repo/releases/$draft_id"
    done
    id=$(gh api --method POST "$repo/releases" --jq .id \
      -f tag_name="$RELEASE_TAG" -f target_commitish="$GITHUB_SHA" \
      -f name="$RELEASE_TAG" -F draft=true -F body=@release-notes.md)
    [[ "$id" =~ ^[0-9]+$ ]] || fail "GitHub returned an invalid draft ID."
    printf '%s@%s\n' "$image" "$digest" > "$asset_name"
    gh api --method POST "https://uploads.github.com/$repo/releases/$id/assets?name=$asset_name" \
      -H 'Content-Type: text/plain' --input "$asset_name" >/dev/null
  fi

  release=$(gh api "$repo/releases/$id")
  jq -e --arg tag "$RELEASE_TAG" '.tag_name == $tag and .prerelease == false' <<<"$release" >/dev/null
  asset=$(asset_id "$release")
  stored=$(gh api "$repo/releases/assets/$asset" -H 'Accept: application/octet-stream')
  digest="${stored#"$image@"}"
  valid_digest "$digest"
  [[ "$stored" == "$image@$digest" ]] || fail "Unexpected image reference in $asset_name."

  if [[ "$(jq -er '.draft | tostring' <<<"$release")" == true ]]; then
    jq -e --arg sha "$source_sha" '.target_commitish == $sha' <<<"$release" >/dev/null
    [[ "$digest" == "$STAGED_DIGEST" ]] || fail "Draft asset does not match the staged image."
    version_digest >/dev/null
    commit=$(tag_commit)
    [[ -z "$commit" ]] || fail "Tag $RELEASE_TAG appeared while staging the draft."

    # Commit point. GitHub publishes the draft and creates its git tag together.
    gh api --method PATCH "$repo/releases/$id" -F draft=false -f make_latest=true >/dev/null
  else
    # A fresh dispatch can resume from newer main once the original job expires.
    source_sha=$commit
    require_published_commit "$release" "$source_sha"
    docker buildx imagetools inspect --raw "$image@$digest" |
      jq -e --arg version "$RELEASE_VERSION" '.annotations["org.opencontainers.image.version"] == $version' >/dev/null
    verify_provenance "$source_sha"
  fi

  # A lost publication response is recovered by re-running this job. It reads the
  # published asset and rolls forward without editing the release or rebuilding.
  for delay in 0 5 10; do
    sleep "$delay"
    commit=$(tag_commit)
    [[ "$commit" == "$source_sha" ]] && break
    [[ -z "$commit" ]] || fail "Published tag $RELEASE_TAG points to another commit."
  done
  [[ "$commit" == "$source_sha" ]] || fail "The release tag has not propagated. Re-run this job."

  existing=$(version_digest)
  if [[ -z "$existing" ]]; then
    promote "$RELEASE_VERSION"
  fi
  for delay in 0 5 10; do
    sleep "$delay"
    latest=$(gh api "$repo/releases/latest") || continue
    if [[ "$(jq -er .id <<<"$latest")" == "$id" ]]; then
      existing=$(registry_digest "$image:latest")
      if [[ "$existing" != "$digest" ]]; then
        promote latest
      fi
      return
    fi
    latest_tag=$(jq -er .tag_name <<<"$latest")
    if [[ "$latest_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ &&
      "$(printf '%s\n' "$RELEASE_TAG" "$latest_tag" | sort -V | tail -n 1)" == "$latest_tag" ]]; then
      echo "Release $RELEASE_TAG is superseded by $latest_tag. Leaving latest in place."
      return
    fi
  done
  fail "GitHub does not yet show $RELEASE_TAG or a newer version as Latest. Re-run this job."
}

case "$1" in
  check) check ;;
  publish) publish ;;
  *) fail "Usage: $0 check|publish" ;;
esac
