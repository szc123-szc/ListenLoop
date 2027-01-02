plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.listenloop.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.listenloop.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "0.9.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

// Automatically bundle the shared desktop JS engines & 35k offline dictionaries into APK assets
val syncSharedAssets by tasks.registering(Copy::class) {
    val repoRoot = rootProject.projectDir.parentFile
    into(layout.projectDirectory.dir("src/main/assets/shared"))

    from(File(repoRoot, "src")) {
        include(
            "subtitle-parser.js",
            "dict-service.js",
            "fsrs.js",
            "vocab-store.js",
            "review-engine.js",
            "ai-service.js"
        )
        into("src")
    }

    from(File(repoRoot, "data")) {
        include("dict.json", "phrases.json")
        into("data")
    }
}

tasks.named("preBuild") {
    dependsOn(syncSharedAssets)
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
}
