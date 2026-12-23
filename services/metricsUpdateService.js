class MetricsUpdateService {
  constructor(dynamodb) {
    this.dynamodb = dynamodb;
    // Define question bank sizes with random counts
    this.questionBankSizes = this.initializeQuestionBankSizes();
  }

  initializeQuestionBankSizes() {
    const modulesData = [
      {
        category: "Fundamentals",
        topics: ["ABG", "ABO Blood Group", "Basic EHG Concept", "Dosage Calculation", "IV Fluid", "Electrolyte Imbalance", "LAB"],
      },
      {
        category: "Holistic Health Assessment", 
        topics: ["Head-To-Toe Assessment", "Head-To-Toe Assessment Template", "Cranial Nerve"],
      },
      {
        category: "Pharmacology",
        topics: [
          "Antimicrobials", "Antilipidemics", "Hematopoietic Medications", "ANS Overview", "Adrenergic Agonist Medications",
          "Adrenergic Antagonist Medications", "PSNS Overview + Cholinergic Medications", "Anticholinergic",
          "Medication Therapy for Hypertension", "Medication Therapy for Heart Failure",
          "Antidysrhythmic Medications", "Medication Therapy for Angina", "Medication Therapy for Fluid Volume Excess"
        ],
      },
      {
        category: "Mental Health Nursing",
        topics: [
          "Anxiety Disorders & OCD", "Bipolar Mood Disorders", "Childhood & Neurodevelopmetal Disorders", "Defense Mechanisms",
          "Eating Disorders", "Major Depressive Disorders", "Personality Disorders", "Schizophrenia Spectrum Disorders",
          "Substance use Disorders", "Trauma & Stressor-Related & Dissociative Disorders"
        ],
      },
      {
        category: "Maternity",
        topics: [
          "Abruptio Placentae", "Electronic Fetal Heart Rate Monitoring", "Fetal Growth & Development", "Signs Of Pregnancy",
          "Measuring Fundal Height", "Gestational Diabetes Mellitus", "Labor & Delivery", "Medication Used During Labor & Delivery",
          "Newborn", "Newborn Complications", "Placental Previa", "Postpartum", "Preeclampsia", "Pregnancy Terminology", "RH Incompatibility In Pregnancy",
        ],
      },
      {
        category: "Pediatrics",
        topics: [
          "Infant", "Toddler", "Preschool", "School age", "Adolescence", "Cardia Disorders", "Genitourinary (GU) Disorder",
          "Neurological Disorder", "Respiratory Disorder",
        ],
      },
      {
        category: "MED-SURG 1&2",
        topics: [
          "Altered Immunity Disorders", "Cardiac Disorders", "Endocrine Disorders", "Gastrointestinal Disorders", "Hemodynamic Monitoring",
          "Musculoskeletal Disorder", "Neurologic Disorder", "Pacemakers", "Pulmonary Disorders", "Sepsis",
          "Sexually Transmitted Infections", "Shock", "Trauma", "Transplant Rejection",
        ],
      },
    ];

    // Generate random question counts
    const getRandomCount = () => Math.floor(Math.random() * 100) + 50; // 50-150 questions

    return {
      "Module Mastery": modulesData.reduce((acc, module) => {
        acc[module.category] = module.topics.reduce((topicAcc, topic) => {
          topicAcc[topic] = getRandomCount();
          return topicAcc;
        }, {});
        return acc;
      }, {}),
      "Course Complete": modulesData.reduce((acc, module) => {
        acc[module.category] = getRandomCount() * 2; // More questions for course complete
        return acc;
      }, {}),
      "NCLEX Ready": {
        "Safe and Effective Care": 500,
        "Health Promotion": 400,
        "Psychosocial Integrity": 350,
        "Physiological Integrity": 450
      }
    };
  }

  async updateMetricsAfterExam(examResult) {
    const {
      userId,
      percentage,
      categoryStats,
      createdAt,
      examId,
      type,
      timeSpent,
      results
    } = examResult;

    // Map exam type to module type
    const moduleType = this.mapExamTypeToModuleType(type);
    const date = new Date(createdAt);
    const year = date.getFullYear().toString();
    const month = `${year}-${(date.getMonth() + 1).toString().padStart(2, '0')}`;
    const week = `${year}-W${this.getWeekNumber(date)}`;
    const dayOfWeek = date.getDay().toString();

    // Get current metrics
    const metrics = await this.getUserMetrics(userId);
    
    // Extract questions attempted
    const questionsAttempted = results
      .filter(q => q.isAttempted)
      .map(q => q.id);

    // Update for specific module
    await this.updateModuleMetrics(
      metrics, 
      moduleType, 
      percentage, 
      categoryStats, 
      date, year, month, week, dayOfWeek,
      timeSpent,
      questionsAttempted,
      results // Pass results here
    );
    
    // Save updated metrics
    await this.saveUserMetrics(userId, metrics);
  }

  mapExamTypeToModuleType(examType) {
    const typeMap = {
      'module': 'Module Mastery',
      'course': 'Course Complete', 
      'nclex': 'NCLEX Ready'
    };
    return typeMap[examType] || 'Module Mastery';
  }

  async updateModuleMetrics(metrics, moduleType, percentage, categoryStats, date, year, month, week, dayOfWeek, timeSpent, questionsAttempted, results) {
    // Initialize module if it doesn't exist
    if (!metrics.modules[moduleType]) {
      metrics.modules[moduleType] = this.createEmptyModule(moduleType);
    }

    const module = metrics.modules[moduleType];

    // Update Knowledge Competence (same for all modules) - FIXED: removed async
    this.updateKnowledgeCompetence(module.knowledgeCompetence, percentage, date, year, month, week, dayOfWeek);
    
    // Update Subject Mastery based on module type - FIXED: removed async
    if (moduleType === "Module Mastery") {
      this.updateModuleMasterySubjectMastery(module.subjectMastery, categoryStats, year, month, week);
    } else {
      this.updateCourseCompleteSubjectMastery(module.subjectMastery, categoryStats, year, month, week);
    }
    
    // Update Question Bank Progress - FIXED: removed async
    this.updateQuestionBankProgress(module.questionBankProgress, questionsAttempted, moduleType, categoryStats, results);
    
    // Update NCLEX-specific metrics - FIXED: removed async
    if (moduleType === "NCLEX Ready") {
      this.updateNCLEXReadiness(module.nclexReadiness, percentage, year, month, week);
      this.updateTimeManagement(module.timeManagement, timeSpent, year, month, week);
    }
  }

  // FIXED: Added missing updateKnowledgeCompetence method
  updateKnowledgeCompetence(kc, percentage, date, year, month, week, dayOfWeek) {
    // Update overall
    this.updateAverage(kc.overall, percentage);

    // Update yearly
    if (!kc.yearly[year]) {
      kc.yearly[year] = this.createEmptyStats();
    }
    this.updateAverage(kc.yearly[year], percentage);

    // Update monthly
    if (!kc.monthly[month]) {
      kc.monthly[month] = this.createEmptyStats();
    }
    this.updateAverage(kc.monthly[month], percentage);

    // Update weekly
    if (!kc.weekly[week]) {
      kc.weekly[week] = {
        ...this.createEmptyStats(),
        days: {}
      };
    }
    this.updateAverage(kc.weekly[week], percentage);

    // Update daily within week
    if (!kc.weekly[week].days[dayOfWeek]) {
      kc.weekly[week].days[dayOfWeek] = this.createEmptyStats();
    }
    this.updateAverage(kc.weekly[week].days[dayOfWeek], percentage);
  }

  // FIXED: Removed async from these methods
  updateModuleMasterySubjectMastery(sm, categoryStats, year, month, week) {
    categoryStats.forEach(categoryStat => {
      const { category, percentage, subcategories } = categoryStat;
      
      // Process main category (without subtopics for overall)
      if (!sm.overall[category]) {
        sm.overall[category] = {
          totalExams: 0,
          totalPercentage: 0,
          avgPercentage: 0,
          subTopics: {}
        };
      }
      
      // Update main topic average
      this.updateAverage(sm.overall[category], percentage);
      
      // Process each subcategory
      if (subcategories) {
        Object.entries(subcategories).forEach(([subTopic, subStats]) => {
          // Update subtopic
          if (!sm.overall[category].subTopics[subTopic]) {
            sm.overall[category].subTopics[subTopic] = this.createEmptyStats();
          }
          this.updateAverage(sm.overall[category].subTopics[subTopic], subStats.percentage);

          // Update yearly
          if (!sm.yearly[year]) sm.yearly[year] = {};
          if (!sm.yearly[year][category]) {
            sm.yearly[year][category] = {
              totalExams: 0,
              totalPercentage: 0,
              avgPercentage: 0,
              subTopics: {}
            };
          }
          this.updateAverage(sm.yearly[year][category], percentage);
          
          if (!sm.yearly[year][category].subTopics[subTopic]) {
            sm.yearly[year][category].subTopics[subTopic] = this.createEmptyStats();
          }
          this.updateAverage(sm.yearly[year][category].subTopics[subTopic], subStats.percentage);

          // Update monthly
          if (!sm.monthly[month]) sm.monthly[month] = {};
          if (!sm.monthly[month][category]) {
            sm.monthly[month][category] = {
              totalExams: 0,
              totalPercentage: 0,
              avgPercentage: 0,
              subTopics: {}
            };
          }
          this.updateAverage(sm.monthly[month][category], percentage);
          
          if (!sm.monthly[month][category].subTopics[subTopic]) {
            sm.monthly[month][category].subTopics[subTopic] = this.createEmptyStats();
          }
          this.updateAverage(sm.monthly[month][category].subTopics[subTopic], subStats.percentage);

          // Update weekly
          if (!sm.weekly[week]) sm.weekly[week] = {};
          if (!sm.weekly[week][category]) {
            sm.weekly[week][category] = {
              totalExams: 0,
              totalPercentage: 0,
              avgPercentage: 0,
              subTopics: {}
            };
          }
          this.updateAverage(sm.weekly[week][category], percentage);
          
          if (!sm.weekly[week][category].subTopics[subTopic]) {
            sm.weekly[week][category].subTopics[subTopic] = this.createEmptyStats();
          }
          this.updateAverage(sm.weekly[week][category].subTopics[subTopic], subStats.percentage);
        });
      }
    });
  }

  // FIXED: Removed async
  updateCourseCompleteSubjectMastery(sm, categoryStats, year, month, week) {
    categoryStats.forEach(categoryStat => {
      const { category, percentage } = categoryStat;
      
      // Update overall
      if (!sm.overall[category]) {
        sm.overall[category] = this.createEmptyStats();
      }
      this.updateAverage(sm.overall[category], percentage);

      // Update yearly
      if (!sm.yearly[year]) sm.yearly[year] = {};
      if (!sm.yearly[year][category]) {
        sm.yearly[year][category] = this.createEmptyStats();
      }
      this.updateAverage(sm.yearly[year][category], percentage);

      // Update monthly
      if (!sm.monthly[month]) sm.monthly[month] = {};
      if (!sm.monthly[month][category]) {
        sm.monthly[month][category] = this.createEmptyStats();
      }
      this.updateAverage(sm.monthly[month][category], percentage);

      // Update weekly
      if (!sm.weekly[week]) sm.weekly[week] = {};
      if (!sm.weekly[week][category]) {
        sm.weekly[week][category] = this.createEmptyStats();
      }
      this.updateAverage(sm.weekly[week][category], percentage);
    });
  }

  // FIXED: Removed async
  updateQuestionBankProgress(qbp, questionsAttempted, moduleType, categoryStats, results) {
    // Remove attemptedQuestionIds storage completely
    delete qbp.attemptedQuestionIds;
  
    // Update overall progress
    const totalQuestions = this.getTotalQuestions(moduleType);
    
    // Calculate new attempted count based on current exam + existing progress
    const currentExamAttempts = questionsAttempted.length;
    const existingAttempted = qbp.overall?.attemptedQuestions || 0;
    const totalAttempted = existingAttempted + currentExamAttempts;
    
    qbp.overall = {
      totalQuestions: totalQuestions,
      attemptedQuestions: Math.min(totalAttempted, totalQuestions),
      percentage: Math.round((Math.min(totalAttempted, totalQuestions) / totalQuestions) * 100)
    };
  
    // Update progress by category/subtopic
    if (moduleType === "Module Mastery") {
      this.updateModuleMasteryQuestionProgress(qbp, questionsAttempted, categoryStats, results);
    } else if (moduleType === "Course Complete") {
      this.updateCourseCompleteQuestionProgress(qbp, questionsAttempted, categoryStats, results);
    } else if (moduleType === "NCLEX Ready") {
      this.updateNCLEXQuestionProgress(qbp, questionsAttempted, categoryStats, results);
    }
  }

  // FIXED: Removed async and added missing methods
  updateModuleMasteryQuestionProgress(qbp, attemptedSet, categoryStats, results) {
    qbp.bySubTopic = qbp.bySubTopic || {};
    
    // Count attempts per subtopic from this exam
    const currentExamAttempts = {};
    results.forEach(question => {
      if (question.isAttempted && question.subcategory) {
        if (!currentExamAttempts[question.subcategory]) {
          currentExamAttempts[question.subcategory] = new Set();
        }
        currentExamAttempts[question.subcategory].add(question.id);
      }
    });

    // Update each subtopic
    categoryStats.forEach(categoryStat => {
      if (categoryStat.subcategories) {
        Object.entries(categoryStat.subcategories).forEach(([subTopic, subStats]) => {
          const totalSubTopicQuestions = this.questionBankSizes["Module Mastery"][categoryStat.category]?.[subTopic] || 0;
          
          // Get existing attempted count for this subtopic
          const existingAttempted = qbp.bySubTopic[subTopic]?.attemptedQuestions || 0;
          // Add new attempts from this exam
          const newAttempts = currentExamAttempts[subTopic]?.size || 0;
          const totalAttempted = existingAttempted + newAttempts;
          
          qbp.bySubTopic[subTopic] = {
            totalQuestions: totalSubTopicQuestions,
            attemptedQuestions: Math.min(totalAttempted, totalSubTopicQuestions),
            percentage: totalSubTopicQuestions > 0 ? 
              Math.round((Math.min(totalAttempted, totalSubTopicQuestions) / totalSubTopicQuestions) * 100) : 0
          };
        });
      }
    });
  }

  updateCourseCompleteQuestionProgress(qbp, attemptedSet, categoryStats, results) {
    qbp.byTopic = qbp.byTopic || {};
    
    // Count attempts per topic from this exam
    const currentExamAttempts = {};
    results.forEach(question => {
      if (question.isAttempted && question.category) {
        if (!currentExamAttempts[question.category]) {
          currentExamAttempts[question.category] = new Set();
        }
        currentExamAttempts[question.category].add(question.id);
      }
    });

    // Update each topic
    categoryStats.forEach(categoryStat => {
      const totalTopicQuestions = this.questionBankSizes["Course Complete"][categoryStat.category] || 0;
      
      // Get existing attempted count for this topic
      const existingAttempted = qbp.byTopic[categoryStat.category]?.attemptedQuestions || 0;
      // Add new attempts from this exam
      const newAttempts = currentExamAttempts[categoryStat.category]?.size || 0;
      const totalAttempted = existingAttempted + newAttempts;
      
      qbp.byTopic[categoryStat.category] = {
        totalQuestions: totalTopicQuestions,
        attemptedQuestions: Math.min(totalAttempted, totalTopicQuestions),
        percentage: totalTopicQuestions > 0 ? 
          Math.round((Math.min(totalAttempted, totalTopicQuestions) / totalTopicQuestions) * 100) : 0
      };
    });
  }

  updateNCLEXQuestionProgress(qbp, attemptedSet, categoryStats, results) {
    qbp.byCategory = qbp.byCategory || {};
    
    // Similar logic as Course Complete but for NCLEX categories
    const currentExamAttempts = {};
    results.forEach(question => {
      if (question.isAttempted && question.category) {
        if (!currentExamAttempts[question.category]) {
          currentExamAttempts[question.category] = new Set();
        }
        currentExamAttempts[question.category].add(question.id);
      }
    });

    categoryStats.forEach(categoryStat => {
      const totalCategoryQuestions = this.questionBankSizes["NCLEX Ready"][categoryStat.category] || 0;
      
      const existingAttempted = qbp.byCategory[categoryStat.category]?.attemptedQuestions || 0;
      const newAttempts = currentExamAttempts[categoryStat.category]?.size || 0;
      const totalAttempted = existingAttempted + newAttempts;
      
      qbp.byCategory[categoryStat.category] = {
        totalQuestions: totalCategoryQuestions,
        attemptedQuestions: Math.min(totalAttempted, totalCategoryQuestions),
        percentage: totalCategoryQuestions > 0 ? 
          Math.round((Math.min(totalAttempted, totalCategoryQuestions) / totalCategoryQuestions) * 100) : 0
      };
    });
  }

  // NCLEX Readiness and Time Management methods (same as before)
  async updateNCLEXReadiness(nr, percentage, year, month, week) {
    this.updateAverage(nr.overall, percentage);
    
    if (!nr.yearly[year]) nr.yearly[year] = this.createEmptyStats();
    this.updateAverage(nr.yearly[year], percentage);

    if (!nr.monthly[month]) nr.monthly[month] = this.createEmptyStats();
    this.updateAverage(nr.monthly[month], percentage);

    if (!nr.weekly[week]) nr.weekly[week] = this.createEmptyStats();
    this.updateAverage(nr.weekly[week], percentage);
  }

  async updateTimeManagement(tm, timeSpent, year, month, week) {
    if (!timeSpent) return;

    // Update overall
    tm.overall.totalExams = (tm.overall.totalExams || 0) + 1;
    tm.overall.totalTimeInSeconds = (tm.overall.totalTimeInSeconds || 0) + timeSpent;
    tm.overall.avgTimeInSeconds = Math.round(tm.overall.totalTimeInSeconds / tm.overall.totalExams);
    tm.overall.displayTime = this.secondsToHoursMinutes(tm.overall.avgTimeInSeconds);

    const updateTimeStats = (timeObj, timeInSeconds) => {
      timeObj.totalExams = (timeObj.totalExams || 0) + 1;
      timeObj.totalTimeInSeconds = (timeObj.totalTimeInSeconds || 0) + timeInSeconds;
      timeObj.avgTimeInSeconds = Math.round(timeObj.totalTimeInSeconds / timeObj.totalExams);
      timeObj.displayTime = this.secondsToHoursMinutes(timeObj.avgTimeInSeconds);
    };

    if (!tm.yearly[year]) tm.yearly[year] = this.createEmptyTimeStats();
    updateTimeStats(tm.yearly[year], timeSpent);

    if (!tm.monthly[month]) tm.monthly[month] = this.createEmptyTimeStats();
    updateTimeStats(tm.monthly[month], timeSpent);

    if (!tm.weekly[week]) tm.weekly[week] = this.createEmptyTimeStats();
    updateTimeStats(tm.weekly[week], timeSpent);
  }

  // Helper methods
  secondsToHoursMinutes(seconds) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return `${hours}h ${minutes}m`;
  }

  createEmptyTimeStats() {
    return {
      avgTimeInSeconds: 0,
      totalExams: 0,
      totalTimeInSeconds: 0,
      displayTime: "0h 0m"
    };
  }

  getTotalQuestions(moduleType) {
    const sizes = this.questionBankSizes[moduleType];
    if (!sizes) return 0;
    
    if (moduleType === "Module Mastery") {
      return Object.values(sizes).reduce((total, subtopics) => {
        return total + Object.values(subtopics).reduce((sum, count) => sum + count, 0);
      }, 0);
    } else {
      return Object.values(sizes).reduce((sum, count) => sum + count, 0);
    }
  }

  updateAverage(stats, newPercentage) {
    stats.totalExams = (stats.totalExams || 0) + 1;
    stats.totalPercentage = (stats.totalPercentage || 0) + newPercentage;
    stats.avgPercentage = Math.round(stats.totalPercentage / stats.totalExams);
  }

  createEmptyModule(moduleType) {
    const baseModule = {
      knowledgeCompetence: this.createEmptyKnowledgeCompetence(),
      subjectMastery: this.createEmptySubjectMastery(),
      questionBankProgress: {
        overall: {
          totalQuestions: this.getTotalQuestions(moduleType),
          attemptedQuestions: 0,
          percentage: 0
        },
        attemptedQuestionIds: []
      }
    };

    if (moduleType === "NCLEX Ready") {
      baseModule.nclexReadiness = {
        overall: this.createEmptyStats(),
        yearly: {},
        monthly: {},
        weekly: {}
      };
      baseModule.timeManagement = {
        overall: this.createEmptyTimeStats(),
        yearly: {},
        monthly: {},
        weekly: {}
      };
      baseModule.questionBankProgress.byCategory = {};
    } else if (moduleType === "Module Mastery") {
      baseModule.questionBankProgress.bySubTopic = {};
    } else if (moduleType === "Course Complete") {
      baseModule.questionBankProgress.byTopic = {};
    }

    return baseModule;
  }

  createEmptyKnowledgeCompetence() {
    return {
      overall: this.createEmptyStats(),
      yearly: {},
      monthly: {},
      weekly: {}
    };
  }

  createEmptySubjectMastery() {
    return {
      overall: {},
      yearly: {},
      monthly: {},
      weekly: {}
    };
  }

  createEmptyStats() {
    return {
      totalExams: 0,
      totalPercentage: 0,
      avgPercentage: 0
    };
  }

  getWeekNumber(date) {
    const firstDayOfYear = new Date(date.getFullYear(), 0, 1);
    const pastDaysOfYear = (date.getTime() - firstDayOfYear.getTime()) / 86400000;
    return Math.ceil((pastDaysOfYear + firstDayOfYear.getDay() + 1) / 7);
  }

  async getUserMetrics(userId) {
    try {
      const result = await this.dynamodb.get({
        TableName: 'Nurse-userMetrics',
        Key: {
          PK: `USER#${userId}`,
          SK: 'METRICS#SUMMARY'
        }
      });

      return result.Item || {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
        userId,
        modules: {
          "Module Mastery": this.createEmptyModule("Module Mastery"),
          "Course Complete": this.createEmptyModule("Course Complete"),
          "NCLEX Ready": this.createEmptyModule("NCLEX Ready")
        },
        lastUpdated: new Date().toISOString()
      };
    } catch (error) {
      return {
        PK: `USER#${userId}`,
        SK: 'METRICS#SUMMARY',
        userId,
        modules: {
          "Module Mastery": this.createEmptyModule("Module Mastery"),
          "Course Complete": this.createEmptyModule("Course Complete"),
          "NCLEX Ready": this.createEmptyModule("NCLEX Ready")
        },
        lastUpdated: new Date().toISOString()
      };
    }
  }

  async saveUserMetrics(userId, metrics) {
    metrics.lastUpdated = new Date().toISOString();
    
    await this.dynamodb.put({
      TableName: 'Nurse-userMetrics',
      Item: metrics
    });
  }
}

module.exports = { MetricsUpdateService };