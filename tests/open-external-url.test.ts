import { describe, expect, it } from "vitest"
import { openExternalUrl } from "../src/shared/open-external-url"

describe("openExternalUrl：只放行 http(s) 链接（授权链接来自第三方服务器，不能被用来启动本地程序）", () => {
  for (const bad of ["file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-msdt:/id", "calc.exe", "", "cmd /c calc"]) {
    it(`拒绝 ${JSON.stringify(bad)}`, async () => {
      await expect(openExternalUrl(bad)).rejects.toThrow()
    })
  }
})
