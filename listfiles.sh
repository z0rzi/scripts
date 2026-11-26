#!/usr/bin/env bash

if [ $# -gt 0 ]; then
    path=$1
else
    path="."
fi

{ rg --files -- "$path" || find "$path" -type f; } | datesort.ts
