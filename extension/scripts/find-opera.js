#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

const fs = require('fs');
const path = require('path');

const PF86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
const PF = process.env['PROGRAMFILES'] || 'C:\\Program Files';
const LOCALAPPDATA =
  process.env['LOCALAPPDATA'] ||
  path.join(process.env['USERPROFILE'] || 'C:\\Users\\unknown', 'AppData', 'Local');

const POSSIBLE = [
  PF86 + '\\Opera GX\\opera.exe',
  PF86 + '\\Opera\\opera.exe',
  PF + '\\Opera GX\\opera.exe',
  PF + '\\Opera\\opera.exe',
  LOCALAPPDATA + '\\Programs\\Opera GX\\opera.exe',
  LOCALAPPDATA + '\\Programs\\Opera\\opera.exe',
];

function find() {
  for (const p of POSSIBLE) {
    try {
      fs.accessSync(p, fs.constants.F_OK);
      return p;
    } catch (e) {
      /* not present */
    }
  }
  return null;
}

if (require.main === module) {
  const opera = find();
  if (!opera) {
    console.error('Opera not found in common install paths.');
    console.error('Expected one of:');
    for (const p of POSSIBLE) console.error('  ' + p);
    process.exit(1);
  }
  console.log(opera);
}

module.exports = { findOpera: find };
