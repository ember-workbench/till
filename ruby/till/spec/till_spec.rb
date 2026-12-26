# frozen_string_literal: true

RSpec.describe Till do
  it "has the version of the gem" do
    expect(Till::VERSION).to eq("0.2.1")
  end

  it "follows the version of spec/VERSION" do
    expect(Till::SPEC_VERSION).to eq(File.read(Vectors.path("VERSION")).strip)
  end

  it "has no keys before define" do
    expect([described_class.keys, described_class.public_config]).to eq([[], {}])
    expect(described_class.check!.summary).to start_with("Till: 0 keys present")
  end

  it "takes the environment name from TILL_ENV" do
    ENV["TILL_ENV"] = "production"
    expect(described_class.environment).to eq("production")
    ENV["TILL_ENV"] = ""
    expect(described_class.environment).to be_nil
  end
end
