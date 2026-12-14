# frozen_string_literal: true

require_relative "lib/till/version"

Gem::Specification.new do |spec|
  spec.name = "till"
  spec.version = Till::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "Typed access to the env vars of a Till manifest, and the till binary."
  spec.description = "Till.env reads the env vars that `till run` gives, with the types that `till gen` writes " \
                     "in config/till.rb. The gem has no store code and no YAML parser."
  spec.homepage = "https://ember-workbench.dev/till/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["homepage_uri"] = spec.homepage
  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/till"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/till/issues"
  spec.metadata["rubygems_mfa_required"] = "true"

  # The release puts the standalone binary for the platform in libexec/. It is not in git.
  spec.files = Dir["lib/**/*.rb", "sig/**/*.rbs", "exe/*", "libexec/*", "LICENSE", "README.md"]
  spec.bindir = "exe"
  spec.executables = ["till"]
  spec.require_paths = ["lib"]
end
