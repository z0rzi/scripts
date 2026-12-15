#!/usr/bin/env bash

if [ $# -eq 0 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
    name=$(basename "$0")
    cat <<USAGE
Prints files in Markdown code blocks, oldest first.

Usage: $name <file>...

Examples:
  $name *.md                            # Markdown files in the current directory
  $name ./dir/**/*.md                   # same, recursive
  $name ./**/2026-*.sql                 # starts with "2026-", ends with ".sql"
  $name ./**/*.component*.{ts,html}     # several extensions
USAGE
    exit 1
fi

IFS=$'\n'

files=$(for file in "$@"; do
    if [ ! -e "$file" ]; then
        echo "No such file: $file" >&2
    elif [ ! -d "$file" ]; then
        echo "$file"
    fi
done)

[ -z "$files" ] && exit 0

# Filenames can contain glob characters, like "[id].ts"
set -f
sorted_files=$(ls -tr -- $files)

for file in $sorted_files; do
    echo "$file : "
    echo -e "\n\`\`\`"
    cat -- "$file"
    echo -e "\n\`\`\`\n\n"
done
