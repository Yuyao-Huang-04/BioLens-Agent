import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listSkillMetadata, parseSkillDocument, parseSkillMetadata, readSkill } from "../lib/skills";
import { IdentificationSchema } from "../lib/schema";
import { enforceSafetyAndConfidenceRules, safeParseIdentifyAnswer } from "../lib/safe-json";

describe("SKILL.md YAML frontmatter", () => {
  it("supports quoted values and folded multiline descriptions", () => {
    const source = '\uFEFF---\r\nname: test-skill\r\ntitle: "标题: 示例"\r\ndescription: >-\r\n  first line\r\n  second line\r\n---\r\n\r\n# Full instructions\r\n\r\nBody content.';
    assert.deepEqual(parseSkillMetadata(source, "test-skill"), {
      id: "test-skill", title: "标题: 示例", description: "first line second line",
    });
    assert.equal(parseSkillDocument(source).body, "# Full instructions\r\n\r\nBody content.");
  });

  it("uses name as the display title when title is omitted", () => {
    assert.equal(parseSkillMetadata("---\nname: example\ndescription: A skill\n---\nBody").title, "example");
  });

  it("rejects missing metadata, invalid YAML, duplicate keys, invalid IDs and directory mismatches", () => {
    for (const source of [
      "No frontmatter", "---\nname: plant\n---\nBody",
      "---\nname: [broken\ndescription: text\n---\nBody",
      "---\nname: plant\nname: fungi\ndescription: text\n---\nBody",
      "---\nname: ../plant\ndescription: text\n---\nBody",
    ]) assert.throws(() => parseSkillMetadata(source));
    assert.throws(() => parseSkillMetadata("---\nname: plant\ndescription: text\n---\nBody", "fungi"));
  });

  it("discovers metadata independently from requiring a nonempty body", () => {
    const metadataOnly = "---\nname: example\ndescription: Metadata only\n---\n";
    assert.equal(parseSkillMetadata(metadataOnly).id, "example");
    assert.throws(() => parseSkillDocument(metadataOnly));
  });

  it("reads the four packaged skills with matching metadata and Markdown instructions", () => {
    const catalog = listSkillMetadata();
    assert.deepEqual(catalog.map((skill) => skill.id), ["animal", "fungi", "insect", "plant"]);
    for (const metadata of catalog) {
      const { body, ...loadedMetadata } = readSkill(metadata.id);
      assert.deepEqual(loadedMetadata, metadata);
      assert.ok(body.startsWith("# "));
    }
  });

  it("rejects paths and unknown Skill IDs at the filesystem boundary", () => {
    for (const id of ["../package.json", "plant/SKILL.md", "C:\\secret", "https://example.com", "unknown"])
      assert.throws(() => readSkill(id));
  });
});

describe("domain report contracts", () => {
  for (const category of ["plant", "animal", "insect"] as const) {
    it(`keeps the ${category} JSON example compatible with parsing and the completed report schema`, () => {
      const body = readSkill(category).body;
      const example = /```json\r?\n([\s\S]*?)\r?\n```/.exec(body);
      assert.ok(example, "The domain Skill must document its JSON fields");
      const extension = JSON.parse(example[1]).identification;
      const payload = enforceSafetyAndConfidenceRules(safeParseIdentifyAnswer(JSON.stringify({
        status: "identified", reply_markdown: "测试报告", clarification_questions: [],
        identification: { ...extension, category, common_name: "测试样本", scientific_name: "Example species",
          confidence: 0.9, taxonomy: { family: "测试科", genus: "测试属" },
          key_visual_features: ["图中可见特征"], habitat_and_care: "生境资料",
          risk_notes: "" },
      })).parsed);
      const id = IdentificationSchema.parse(payload.identification);
      const profile = category === "plant" ? id.plant_profile : category === "animal" ? id.animal_profile : id.insect_profile;
      const tags = category === "plant" ? id.plant_profile?.tags : category === "animal" ? id.animal_tags : id.insect_tags;
      assert.equal(profile?.sections.length, 3);
      assert.equal(tags?.length, 4);
      assert.ok(id.geography_tags);
      assert.ok(payload.reply_markdown.includes(profile!.fun_fact));
      for (const other of ["plant", "animal", "insect"].filter((id) => id !== category)) {
        assert.equal(extension[`${other}_profile`], undefined);
      }
      assert.ok(body.includes("普通专家追问按用户问题用 Markdown 回答"));
    });
  }
});
