import { expect, test } from "bun:test";
import { printMacOptions } from "./enrollment";

const command = "curl -fsSL 'https://cp.example.com/install/mac.sh' | sudo sh -s -- 'cet_abc'";

test("add-mac shows the install script and the package with its enroll command", () => {
  const lines: string[] = [];
  printMacOptions(
    {
      command,
      macPackage: {
        url: "https://cp.example.com/install/mac.pkg",
        enrollCommand:
          "sudo /opt/cloudable/agent enroll --url 'https://cp.example.com' --token 'cet_abc'",
        notarized: true,
      },
    },
    (line) => lines.push(line),
  );
  const text = lines.join("\n");
  expect(text).toContain(command);
  expect(text).toContain("https://cp.example.com/install/mac.pkg");
  expect(text).toContain("sudo /opt/cloudable/agent enroll --url");
  expect(text).toContain("notarized");
});

test("without a package it says so, and still shows the script", () => {
  const lines: string[] = [];
  printMacOptions({ command, macPackage: null }, (line) => lines.push(line));
  expect(lines.join("\n")).toContain(command);
  expect(lines.join("\n")).toContain("has none");
});
