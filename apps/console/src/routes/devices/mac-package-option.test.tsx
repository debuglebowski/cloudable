import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { MacPackageOption } from "./device-enrollment-card";

const pkg = (notarized: boolean) => ({
  url: "https://cp.example/install/mac.pkg",
  enrollCommand: "sudo /opt/cloudable/agent enroll --url 'https://cp.example' --token 'cet_x'",
  notarized,
});

describe("MacPackageOption", () => {
  test("links the package and shows the enroll command", () => {
    const html = renderToStaticMarkup(<MacPackageOption pkg={pkg(true)} />);
    expect(html).toContain('href="https://cp.example/install/mac.pkg"');
    expect(html).toContain("/opt/cloudable/agent enroll");
    expect(html).toContain("signed and notarized");
  });

  test("says an unsigned package is blocked when opened by hand", () => {
    const html = renderToStaticMarkup(<MacPackageOption pkg={pkg(false)} />);
    expect(html).toContain("not signed yet");
    expect(html).toContain("sudo installer -pkg");
  });
});
