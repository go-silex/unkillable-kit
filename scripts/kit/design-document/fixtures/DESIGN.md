---
version: alpha
name: Glass Fern
description: A synthetic visual identity for a field notebook.
colors:
  primary: '#18455a'
  on-primary: '#ffffff'
  light:
    surface: '#fafafa'
    on-surface: '#20242a'
    chart-1: '{colors.primary}'
  dark:
    surface: '#121722'
    on-surface: '#f5f7fb'
    primary: '#b8e3f2'
    on-primary: '#172737'
    chart-1: '{colors.dark.primary}'
---

## Overview

Aim for quiet contrast. The example accent `#b00b1e` in this sentence is not a token.

## Typography

```yaml
typography:
  sans:
    fontFamily: 'Field Sans, sans-serif'
```

## Layout

```yaml
spacing:
  base: 0.375rem
rounded:
  base: 0.5625rem
```

## Components

Use the hover treatment on the primary action, not on surrounding surfaces.

```yaml
components:
  button-primary:
    backgroundColor: '{colors.primary}'
    textColor: '{colors.on-primary}'
    rounded: '{rounded.base}'
  button-primary-hover:
    backgroundColor: '#0e3344'
    padding: '{spacing.base}'
```
