#!/usr/bin/env bash
# Pack dist/bloodvault and dist/libwgpu_native.so into one AppImage, after a Linux x86_64 build.
# Usage: build-appimage.sh <folder with the licenses> <output.AppImage>
set -euo pipefail
licenses=$1
out=$2
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fetch() {
    curl -fsSL --retry 3 -o "$work/$1" "$2"
    echo "$3  $work/$1" | sha256sum -c --quiet
}
# The runtime is pinned too: the tool would fetch whatever is newest.
fetch tool https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage \
    ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0
fetch runtime https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64 \
    2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
chmod +x "$work/tool"

app="$work/BloodVault.AppDir"
mkdir -p "$app/usr/bin" "$app/usr/share/licenses/bloodvault"
install -m 755 "$here/dist/bloodvault" "$here/dist/libwgpu_native.so" "$app/usr/bin/"
cp "$licenses"/* "$app/usr/share/licenses/bloodvault/"
# The logo on a dark tile, so it shows on any desktop.
sed -e 's|viewBox="0 0 64 64"|viewBox="-10 -10 84 84"|' -e 's|width="64" height="64" role|width="256" height="256" role|' \
    -e 's|<path fill="#e5e5e5"|<rect x="-10" y="-10" width="84" height="84" rx="16" fill="#16181c"/>&|' \
    "$here/docs/logo-dark.svg" > "$app/bloodvault.svg"
cat > "$app/bloodvault.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=BloodVault
Comment=Read and write a folder of Markdown notes
Exec=bloodvault %f
Icon=bloodvault
Categories=Office;TextEditor;
MimeType=text/markdown;
Terminal=false
EOF
cat > "$app/AppRun" <<'EOF'
#!/bin/sh
exec "$(dirname "$(readlink -f "$0")")/usr/bin/bloodvault" "$@"
EOF
chmod +x "$app/AppRun"
# The machines that build this have no FUSE.
ARCH=x86_64 "$work/tool" --appimage-extract-and-run --no-appstream --runtime-file "$work/runtime" "$app" "$out"
