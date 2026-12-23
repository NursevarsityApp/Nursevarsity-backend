
export function formatKnowledgeCompetenceDetails(metrics, module, period) {
    try {
      if (!metrics.modules) {
        return {
          grandPerformance: 0,
          days: {
            Monday: 0, Tuesday: 0, Wednesday: 0, Thursday: 0, 
            Friday: 0, Saturday: 0, Sunday: 0
          }
        };
      }
  
      const moduleData = metrics.modules[module];
      if (!moduleData) {
        return {
          grandPerformance: 0,
          days: {
            Monday: 0, Tuesday: 0, Wednesday: 0, Thursday: 0, 
            Friday: 0, Saturday: 0, Sunday: 0
          }
        };
      }
  
      const kc = moduleData.knowledgeCompetence;
      if (!kc) {
        return {
          grandPerformance: 0,
          days: {
            Monday: 0, Tuesday: 0, Wednesday: 0, Thursday: 0, 
            Friday: 0, Saturday: 0, Sunday: 0
          }
        };
      }
  
      switch (period) {
        case 'weekly':
          return formatWeeklyKnowledgeCompetence(kc);
        case 'monthly':
          return formatMonthlyKnowledgeCompetence(kc);
        case 'yearly':
          return formatYearlyKnowledgeCompetence(kc);
        default:
          return formatWeeklyKnowledgeCompetence(kc);
      }
    } catch (error) {
      return {
        grandPerformance: 0,
        days: {
          Monday: 0, Tuesday: 0, Wednesday: 0, Thursday: 0, 
          Friday: 0, Saturday: 0, Sunday: 0
        }
      };
    }
  }

  function formatWeeklyKnowledgeCompetence(kc) {
    try {
      const weeklyData = kc.weekly || {};
      
      // Get ALL weeks data and calculate averages for each day across all weeks
      const dayMap = {
        '1': 'Monday',
        '2': 'Tuesday', 
        '3': 'Wednesday',
        '4': 'Thursday',
        '5': 'Friday',
        '6': 'Saturday',
        '0': 'Sunday'
      };
  
      // Initialize day totals
      const dayTotals = {};
      const dayCounts = {};
      
      Object.keys(dayMap).forEach(dayKey => {
        dayTotals[dayKey] = 0;
        dayCounts[dayKey] = 0;
      });
  
      let grandTotal = 0;
      let grandCount = 0;
  
      // Process all weeks data
      Object.values(weeklyData).forEach(weekData => {
        if (weekData && weekData.days) {
          // Process each day in the week
          Object.keys(dayMap).forEach(dayKey => {
            const dayData = weekData.days[dayKey];
            if (dayData && typeof dayData.avgPercentage === 'number' && dayData.avgPercentage > 0) {
              dayTotals[dayKey] += dayData.avgPercentage;
              dayCounts[dayKey]++;
            }
          });
  
          // Add to grand total for overall average
          if (weekData.avgPercentage && weekData.avgPercentage > 0) {
            grandTotal += weekData.avgPercentage;
            grandCount++;
          }
        }
      });
  
      // Calculate averages for each day
      const days = {};
      Object.keys(dayMap).forEach(dayKey => {
        const dayName = dayMap[dayKey];
        if (dayCounts[dayKey] > 0) {
          days[dayName] = Math.round(dayTotals[dayKey] / dayCounts[dayKey]);
        } else {
          days[dayName] = 0;
        }
      });
  
      // Calculate overall average
      const grandPerformance = grandCount > 0 ? Math.round(grandTotal / grandCount) : 0;
  
      const result = {
        grandPerformance,
        days
      };

      return result;
  
    } catch (error) {
      return {
        grandPerformance: 0,
        days: {
          Monday: 0, Tuesday: 0, Wednesday: 0, Thursday: 0, 
          Friday: 0, Saturday: 0, Sunday: 0
        }
      };
    }
  }

  function formatMonthlyKnowledgeCompetence(kc) {
    try {
      const monthlyData = kc.monthly || {};
      
      // Get all months in order
      const monthsData = {};
      
      // Define month order
      const monthOrder = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 
                         'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      
      // Get current year
      const currentYear = new Date().getFullYear();
      
      // Populate months with data if available, otherwise 0
      monthOrder.forEach(month => {
        // Your data uses "2025-11" format, where 11 = November
        const monthIndex = monthOrder.indexOf(month) + 1; // Jan=1, Feb=2, etc.
        const paddedMonth = monthIndex.toString().padStart(2, '0'); // "01", "02", etc.
        const dataKey = `${currentYear}-${paddedMonth}`; // "2025-11"
        
        if (monthlyData[dataKey]) {
          monthsData[month] = monthlyData[dataKey].avgPercentage || 0;
        } else {
          monthsData[month] = 0;
        }
      });
  
      // Calculate grand performance as average of all months with data
      const monthsWithData = Object.values(monthsData).filter(val => val > 0);
      const grandPerformance = monthsWithData.length > 0 
        ? monthsWithData.reduce((sum, val) => sum + val, 0) / monthsWithData.length 
        : 0;
  
      const result = {
        grandPerformance: grandPerformance,
        months: monthsData
      };
  
      return result;
    } catch (error) {
      console.error('Error in formatMonthlyKnowledgeCompetence:', error);
      // Fallback: return all months with 0%
      const monthsData = {};
      const monthOrder = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 
                         'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      monthOrder.forEach(month => {
        monthsData[month] = 0;
      });
      
      return {
        grandPerformance: 0,
        months: monthsData
      };
    }
  }

  function formatYearlyKnowledgeCompetence(kc) {
    try {
      const yearlyData = kc.yearly || {};
      const formattedYears = {};
  
      Object.entries(yearlyData).forEach(([year, data]) => {
        formattedYears[year] = data.avgPercentage || 0;
      });
  
      // Find latest or current year for grandPerformance
      const currentYear = new Date().getFullYear().toString();
      const grandPerformance = yearlyData[currentYear]?.avgPercentage || 0;
  
      return {
        grandPerformance,
        years: formattedYears
      };
  
    } catch (error) {
      return {
        grandPerformance: 0,
        years: {}
      };
    }
  }